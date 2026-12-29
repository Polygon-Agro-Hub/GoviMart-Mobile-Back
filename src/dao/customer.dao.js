const db = require("../startup/database");

exports.getCustomerProfileDao = async (userId) => {
  const query =
    "SELECT id, cusId, title, firstName, lastName, phoneCode, phoneNumber, nic, docType, email, buyerType, companyName, creditBalance, image FROM marketplaceusers WHERE id = ?";
  const [results] = await db.collectionofficer.promise().query(query, [userId]);
  return results;
};

/**
 * Looks up a marketplace user by email address.
 * Used by the Payments.lk card.saved webhook to resolve customerEmail → userId.
 */
exports.getCustomerByEmailDao = async (email) => {
  const query = "SELECT id FROM marketplaceusers WHERE email = ? LIMIT 1";
  const [results] = await db.collectionofficer.promise().query(query, [email]);
  return results[0] || null;
};

exports.getSuggestionsDao = async () => {
  const query = `
    SELECT DISTINCT 
      mi.id,
      mi.displayName,
      cv.image
    FROM marketplaceitems mi
    JOIN plant_care.cropvariety cv ON mi.varietyId = cv.id
    WHERE mi.category = 'Retail'
    ORDER BY mi.displayName ASC
  `;
  const [results] = await db.collectionofficer.promise().query(query);
  return results;
};

exports.getIncludeItemsDao = async (userId) => {
  const query = `
    SELECT DISTINCT 
      mi.id,
      mi.displayName, 
      cv.image
    FROM preferlist pl 
    JOIN marketplaceitems mi ON pl.mpItemId = mi.id
    JOIN plant_care.cropvariety cv ON mi.varietyId = cv.id
    WHERE pl.userId = ? AND mi.category = 'Retail'
    ORDER BY mi.displayName ASC
  `;
  const [results] = await db.collectionofficer.promise().query(query, [userId]);
  return results;
};

exports.addIncludeItemsDao = async (userId, items) => {
  const placeholders = items.map(() => "?").join(",");
  const isIds = typeof items[0] === "number";
  const field = isIds ? "mi.id" : "mi.displayName";

  const query = `
    INSERT IGNORE INTO preferlist (userId, mpItemId)
    SELECT ?, mi.id
    FROM marketplaceitems mi
    WHERE mi.category = 'Retail' AND ${field} IN (${placeholders})
  `;
  const [results] = await db.collectionofficer
    .promise()
    .query(query, [userId, ...items]);
  return results;
};

exports.deleteIncludeItemsDao = async (userId, items) => {
  const placeholders = items.map(() => "?").join(",");
  const isIds = typeof items[0] === "number";
  const field = isIds ? "mi.id" : "mi.displayName";

  const query = `
    DELETE pl FROM preferlist pl
    JOIN marketplaceitems mi ON pl.mpItemId = mi.id
    WHERE pl.userId = ? AND ${field} IN (${placeholders})
  `;
  const [results] = await db.collectionofficer
    .promise()
    .query(query, [userId, ...items]);
  return results;
};

exports.getExcludeItemsDao = async (userId) => {
  const query = `
    SELECT DISTINCT 
      mi.id,
      mi.displayName, 
      cv.image
    FROM excludelist el 
    JOIN marketplaceitems mi ON el.mpItemId = mi.id
    JOIN plant_care.cropvariety cv ON mi.varietyId = cv.id
    WHERE el.userId = ? AND mi.category = 'Retail'
    ORDER BY mi.displayName ASC
  `;
  const [results] = await db.collectionofficer.promise().query(query, [userId]);
  return results;
};

exports.addExcludeItemsDao = async (userId, items) => {
  const placeholders = items.map(() => "?").join(",");
  const isIds = typeof items[0] === "number";
  const field = isIds ? "mi.id" : "mi.displayName";

  const query = `
    INSERT IGNORE INTO excludelist (userId, mpItemId)
    SELECT ?, mi.id
    FROM marketplaceitems mi
    WHERE mi.category = 'Retail' AND ${field} IN (${placeholders})
  `;
  const [results] = await db.collectionofficer
    .promise()
    .query(query, [userId, ...items]);
  return results;
};

exports.deleteExcludeItemsDao = async (userId, items) => {
  const placeholders = items.map(() => "?").join(",");
  const isIds = typeof items[0] === "number";
  const field = isIds ? "mi.id" : "mi.displayName";

  const query = `
    DELETE el FROM excludelist el
    JOIN marketplaceitems mi ON el.mpItemId = mi.id
    WHERE el.userId = ? AND ${field} IN (${placeholders})
  `;
  const [results] = await db.collectionofficer
    .promise()
    .query(query, [userId, ...items]);
  return results;
};

exports.updateUserStatusDao = async (userId) => {
  const query = `
    UPDATE marketplaceusers
    SET firstTimeUser = 1
    WHERE id = ? AND firstTimeUser = 0
  `;
  const [result] = await db.collectionofficer.promise().query(query, [userId]);
  return result;
};

exports.getSavedAddressesByCustomerIdDao = async (customerId) => {
  const apartmentQuery = `
    SELECT 
      id,
      'Apartment' as buildingType,
      saveAs,
      billingTitle as title,
      billingName as fullName,
      billingPhoneCode1 as phonecode1,
      billingPhone1 as phone1,
      billingPhoneCode2 as phonecode2,
      billingPhone2 as phone2,
      longitude,
      latitude,
      buildingNo,
      buildingName,
      unitNo,
      floorNo,
      houseNo,
      streetName,
      city
    FROM apartment
    WHERE customerId = ?
  `;

  const houseQuery = `
    SELECT 
      id,
      'House' as buildingType,
      saveAs,
      billingTitle as title,
      billingName as fullName,
      billingPhoneCode1 as phonecode1,
      billingPhone1 as phone1,
      billingPhoneCode2 as phonecode2,
      billingPhone2 as phone2,
      longitude,
      latitude,
      NULL as buildingNo,
      NULL as buildingName,
      NULL as unitNo,
      NULL as floorNo,
      houseNo,
      streetName,
      city
    FROM house
    WHERE customerId = ?
  `;

  const [apartmentResults] = await db.collectionofficer
    .promise()
    .query(apartmentQuery, [customerId]);
  const [houseResults] = await db.collectionofficer
    .promise()
    .query(houseQuery, [customerId]);

  const combined = [
    ...apartmentResults.map((r) => ({
      ...r,
      addressKey: `apartment_${r.id}`,
    })),
    ...houseResults.map((r) => ({
      ...r,
      addressKey: `house_${r.id}`,
    })),
  ];

  combined.sort((a, b) => {
    const aName = (a.saveAs || "").trim();
    const bName = (b.saveAs || "").trim();

    if (!aName && !bName) return 0;
    if (!aName) return 1;
    if (!bName) return -1;

    return aName.localeCompare(bName, undefined, { sensitivity: "base" });
  });

  return combined;
};

exports.getAccountDetailsDao = async (userId) => {
  const query = `
    SELECT 
      id,
      cusId,
      title,
      firstName,
      lastName,
      phoneCode,
      phoneNumber,
      phoneCode2,
      phoneNumber2,
      nic,
      docType,
      buyerType,
      email,
      companyPhoneCode,
      companyPhone,
      companyName,
      rateofCus,
      creditBalance,
      nearesCity,
      image
    FROM marketplaceusers
    WHERE id = ?
  `;
  const [results] = await db.collectionofficer.promise().query(query, [userId]);
  return results;
};

exports.getSubscriptionAllocationsDao = async (userId) => {
  // "Today" in Sri Lanka time, whatever timezone the DB server uses
  const today = "DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '+05:30'))";

  const query = `
    SELECT
      os.id,
      os.orderId,
      (
        SELECT GROUP_CONCAT(
          DISTINCT mp.displayName ORDER BY mp.displayName SEPARATOR ', '
        )
        FROM processorders po
        INNER JOIN orderpackage op ON op.orderId = po.id
        INNER JOIN marketplacepackages mp ON mp.id = op.packageId
        WHERE po.orderId = o.id
      ) AS packageName,
      os.usedallocated AS usedAllocated,
      DATE_FORMAT(os.lastSheduleDate, '%Y-%m-%d') AS endsOn,
      (
        SELECT DATE_FORMAT(MAX(opd.pauseDate), '%Y-%m-%d')
        FROM orderpauseddates opd
        WHERE opd.orderId = o.id AND opd.pauseDate >= ${today}
      ) AS pausedUntil
    FROM orders o
    INNER JOIN ordersubcriptions os ON os.orderId = o.id
    WHERE o.userId = ?
      AND o.ordType = 'Subscription'
      AND o.orderApp = 'Marketplace'
      AND os.lastSheduleDate >= ${today}
      AND os.usedallocated IS NOT NULL
    ORDER BY o.createdAt DESC, os.id DESC
  `;
  const [results] = await db.collectionofficer.promise().query(query, [userId]);
  return results;
};

exports.addAddressDao = async (customerId, addressData) => {
  const {
    buildingType,
    saveAs,
    latitude,
    longitude,
    buildingNo,
    buildingName,
    unitNo,
    floorNo,
    houseNo,
    streetName,
    city,
    nearestCity,
  } = addressData;

  const billingTitle = addressData.billingTitle || addressData.title || null;
  const billingName = addressData.billingName || addressData.fullName || null;
  const phonecode1 = addressData.billingPhoneCode1 || addressData.phonecode1 || "+94";
  const phone1 = addressData.billingPhone1 || addressData.phone1 || null;

  const phone2 = addressData.billingPhone2 || addressData.phone2 || null;
  const phonecode2 = phone2
    ? addressData.billingPhoneCode2 || addressData.phonecode2 || "+94"
    : null;
  const resolvedHouseNo = houseNo || buildingNo || null;
  const resolvedCity = city || nearestCity || null;

  // 1. Check for duplicate saveAs across both tables for this customer
  const [[hDup]] = await db.collectionofficer
    .promise()
    .query(
      `SELECT id FROM house WHERE customerId = ? AND LOWER(saveAs) = LOWER(?) LIMIT 1`,
      [customerId, saveAs]
    );
  const [[aDup]] = await db.collectionofficer
    .promise()
    .query(
      `SELECT id FROM apartment WHERE customerId = ? AND LOWER(saveAs) = LOWER(?) LIMIT 1`,
      [customerId, saveAs]
    );
  if (hDup || aDup) {
    const err = new Error(
      `An address named "${saveAs}" already exists for this customer.`
    );
    err.code = "DUPLICATE_SAVE_AS";
    throw err;
  }

  if (buildingType === "Apartment") {
    const query = `
      INSERT INTO apartment (
        customerId, saveAs, billingTitle, billingName,
        billingPhoneCode1, billingPhone1, billingPhoneCode2, billingPhone2,
        longitude, latitude, buildingNo, buildingName, unitNo, floorNo,
        houseNo, streetName, city
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    const [result] = await db.collectionofficer
      .promise()
      .query(query, [
        customerId,
        saveAs,
        billingTitle,
        billingName,
        phonecode1,
        phone1,
        phonecode2,
        phone2,
        longitude || null,
        latitude || null,
        buildingNo || null,
        buildingName || null,
        unitNo || null,
        floorNo || null,
        resolvedHouseNo,
        streetName || null,
        resolvedCity,
      ]);
    return { insertId: result.insertId, buildingType };
  }

  // House
  const query = `
    INSERT INTO house (
      customerId, saveAs, billingTitle, billingName,
      billingPhoneCode1, billingPhone1, billingPhoneCode2, billingPhone2,
      longitude, latitude, houseNo, streetName, city
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const [result] = await db.collectionofficer
    .promise()
    .query(query, [
      customerId,
      saveAs,
      billingTitle,
      billingName,
      phonecode1,
      phone1,
      phonecode2,
      phone2,
      longitude || null,
      latitude || null,
      resolvedHouseNo,
      streetName || null,
      resolvedCity,
    ]);
  return { insertId: result.insertId, buildingType };
};

exports.updateAddressDao = async (addressId, customerId, addressData) => {
  const {
    buildingType,
    originalBuildingType,
    saveAs,
    latitude,
    longitude,
    buildingNo,
    buildingName,
    unitNo,
    floorNo,
    houseNo,
    streetName,
    city,
    nearestCity,
  } = addressData;

  const billingTitle = addressData.billingTitle || addressData.title || null;
  const billingName = addressData.billingName || addressData.fullName || null;
  const phonecode1 = addressData.billingPhoneCode1 || addressData.phonecode1 || "+94";
  const phone1 = addressData.billingPhone1 || addressData.phone1 || null;
  const phone2 = addressData.billingPhone2 || addressData.phone2 || null;
  const phonecode2 = phone2
    ? addressData.billingPhoneCode2 || addressData.phonecode2 || "+94"
    : null;
  const resolvedHouseNo = houseNo || buildingNo || null;
  const resolvedCity = city || nearestCity || null;

  // Determine actual current building type in database if not provided
  let currentType = originalBuildingType;
  if (!currentType) {
    const [[houseRow]] = await db.collectionofficer
      .promise()
      .query(`SELECT id FROM house WHERE id = ? AND customerId = ? LIMIT 1`, [addressId, customerId]);
    currentType = houseRow ? "House" : "Apartment";
  }

  // Check for duplicate saveAs across both tables excluding this address
  const [[hDup]] = await db.collectionofficer
    .promise()
    .query(
      `SELECT id FROM house WHERE customerId = ? AND LOWER(saveAs) = LOWER(?) AND (id != ? OR ? != 'House') LIMIT 1`,
      [customerId, saveAs, addressId, currentType]
    );
  const [[aDup]] = await db.collectionofficer
    .promise()
    .query(
      `SELECT id FROM apartment WHERE customerId = ? AND LOWER(saveAs) = LOWER(?) AND (id != ? OR ? != 'Apartment') LIMIT 1`,
      [customerId, saveAs, addressId, currentType]
    );
  if (hDup || aDup) {
    const err = new Error(
      `An address named "${saveAs}" already exists for this customer.`
    );
    err.code = "DUPLICATE_SAVE_AS";
    throw err;
  }

  // Handle switching building type between House <-> Apartment
  if (currentType !== buildingType) {
    if (buildingType === "Apartment") {
      // Switched from House -> Apartment: delete from house, insert into apartment
      await db.collectionofficer
        .promise()
        .query(`DELETE FROM house WHERE id = ? AND customerId = ?`, [addressId, customerId]);

      const insertQuery = `
        INSERT INTO apartment (
          customerId, saveAs, billingTitle, billingName,
          billingPhoneCode1, billingPhone1, billingPhoneCode2, billingPhone2,
          longitude, latitude, buildingNo, buildingName, unitNo, floorNo,
          houseNo, streetName, city
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;
      const [insertResult] = await db.collectionofficer
        .promise()
        .query(insertQuery, [
          customerId,
          saveAs,
          billingTitle,
          billingName,
          phonecode1,
          phone1,
          phonecode2,
          phone2,
          longitude || null,
          latitude || null,
          buildingNo || null,
          buildingName || null,
          unitNo || null,
          floorNo || null,
          resolvedHouseNo,
          streetName || null,
          resolvedCity,
        ]);
      return { insertId: insertResult.insertId, buildingType: "Apartment", affectedRows: 1 };
    } else {
      // Switched from Apartment -> House: delete from apartment, insert into house
      await db.collectionofficer
        .promise()
        .query(`DELETE FROM apartment WHERE id = ? AND customerId = ?`, [addressId, customerId]);

      const insertQuery = `
        INSERT INTO house (
          customerId, saveAs, billingTitle, billingName,
          billingPhoneCode1, billingPhone1, billingPhoneCode2, billingPhone2,
          longitude, latitude, houseNo, streetName, city
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;
      const [insertResult] = await db.collectionofficer
        .promise()
        .query(insertQuery, [
          customerId,
          saveAs,
          billingTitle,
          billingName,
          phonecode1,
          phone1,
          phonecode2,
          phone2,
          longitude || null,
          latitude || null,
          resolvedHouseNo,
          streetName || null,
          resolvedCity,
        ]);
      return { insertId: insertResult.insertId, buildingType: "House", affectedRows: 1 };
    }
  }

  // Same building type: regular update
  if (buildingType === "Apartment") {
    const query = `
      UPDATE apartment
      SET saveAs = ?, billingTitle = ?, billingName = ?,
          billingPhoneCode1 = ?, billingPhone1 = ?, billingPhoneCode2 = ?, billingPhone2 = ?,
          longitude = ?, latitude = ?, buildingNo = ?, buildingName = ?, unitNo = ?, floorNo = ?,
          houseNo = ?, streetName = ?, city = ?
      WHERE id = ? AND customerId = ?
    `;
    const [result] = await db.collectionofficer
      .promise()
      .query(query, [
        saveAs,
        billingTitle,
        billingName,
        phonecode1,
        phone1,
        phonecode2,
        phone2,
        longitude || null,
        latitude || null,
        buildingNo || null,
        buildingName || null,
        unitNo || null,
        floorNo || null,
        resolvedHouseNo,
        streetName || null,
        resolvedCity,
        addressId,
        customerId,
      ]);
    return result;
  }

  // House
  const query = `
    UPDATE house
    SET saveAs = ?, billingTitle = ?, billingName = ?,
        billingPhoneCode1 = ?, billingPhone1 = ?, billingPhoneCode2 = ?, billingPhone2 = ?,
        longitude = ?, latitude = ?, houseNo = ?, streetName = ?, city = ?
    WHERE id = ? AND customerId = ?
  `;
  const [result] = await db.collectionofficer
    .promise()
    .query(query, [
      saveAs,
      billingTitle,
      billingName,
      phonecode1,
      phone1,
      phonecode2,
      phone2,
      longitude || null,
      latitude || null,
      resolvedHouseNo,
      streetName || null,
      resolvedCity,
      addressId,
      customerId,
    ]);
  return result;
};

exports.deleteAddressDao = async (addressId, customerId, buildingType) => {
  const table = buildingType === "Apartment" ? "apartment" : "house";
  const query = `DELETE FROM ${table} WHERE id = ? AND customerId = ?`;
  const [result] = await db.collectionofficer
    .promise()
    .query(query, [addressId, customerId]);
  return result;
};

exports.updateUserDetailsDao = async (userId, userData) => {
  const allowedKeys = [
    "title",
    "firstName",
    "lastName",
    "phoneCode",
    "phoneNumber",
    "phoneCode2",
    "phoneNumber2",
    "nic",
    "docType",
    "email",
    "companyPhoneCode",
    "companyPhone",
    "companyName",
    "buyerType",
    "image",
  ];

  const fieldsToUpdate = [];
  const values = [];

  for (const key of allowedKeys) {
    if (userData[key] !== undefined) {
      fieldsToUpdate.push(`${key} = ?`);
      let val = userData[key];
      if (key === "image") {
        val = val && typeof val === "string" && val.trim() !== "" ? val.trim() : null;
      }
      values.push(val);
    }
  }

  if (fieldsToUpdate.length === 0) {
    return { affectedRows: 0 };
  }

  values.push(userId);
  const query = `
    UPDATE marketplaceusers
    SET ${fieldsToUpdate.join(", ")}
    WHERE id = ?
  `;
  const [result] = await db.collectionofficer
    .promise()
    .query(query, values);
  return result;
};

exports.deleteUserAccountDao = async (userId) => {
  let connection;
  try {
    connection = await db.collectionofficer.promise().getConnection();
    await connection.beginTransaction();

    // 1. Re-validate credit balance & processing orders within transaction
    const [userRows] = await connection.query(
      `SELECT creditBalance FROM marketplaceusers WHERE id = ? FOR UPDATE`,
      [userId]
    );

    if (!userRows || userRows.length === 0) {
      await connection.rollback();
      return { affectedRows: 0 };
    }

    const creditBalance = Number(userRows[0].creditBalance || 0);
    if (creditBalance < 0) {
      await connection.rollback();
      const error = new Error(
        "You have a negative Polygon Wallet on your account. Please clear the outstanding balance before deleting your account."
      );
      error.statusCode = 400;
      throw error;
    }

    const [orderRows] = await connection.query(
      `SELECT COUNT(o.id) AS processingCount
       FROM orders o
       JOIN processorders po ON po.orderId = o.id
       WHERE o.userId = ?
         AND (po.status IS NULL OR po.status NOT IN ('Delivered', 'Picked up', 'Return', 'Return Received', 'Cancelled'))`,
      [userId]
    );

    const processingCount = Number(orderRows[0]?.processingCount || 0);
    if (processingCount > 0) {
      await connection.rollback();
      const error = new Error(
        "You have processing orders. Once all of them are completed, you may delete your account."
      );
      error.statusCode = 400;
      throw error;
    }

    // 2. Delete house and apartment records
    await connection.query(`DELETE FROM house WHERE customerId = ?`, [userId]);
    await connection.query(`DELETE FROM apartment WHERE customerId = ?`, [userId]);

    // 3. Delete dashuserhouse and dashuserapartment records if applicable
    try {
      await connection.query(`DELETE FROM dashuserhouse WHERE userId = ?`, [userId]);
    } catch (e) {
      try {
        await connection.query(`DELETE FROM dashuserhouse WHERE customerId = ?`, [userId]);
      } catch (err) {
        // Safe fallback if table/column does not exist
      }
    }

    try {
      await connection.query(`DELETE FROM dashuserapartment WHERE userId = ?`, [userId]);
    } catch (e) {
      try {
        await connection.query(`DELETE FROM dashuserapartment WHERE customerId = ?`, [userId]);
      } catch (err) {
        // Safe fallback if table/column does not exist
      }
    }

    // 4. Delete preferlist and excludelist records
    await connection.query(`DELETE FROM preferlist WHERE userId = ?`, [userId]);
    await connection.query(`DELETE FROM excludelist WHERE userId = ?`, [userId]);

    // 5. Update marketplaceusers record: clear personal data, keep nic, buyerType, created_at, cusId, id
    // and update deletedAt = NOW(), isActive = 0
    const updateQuery = `
      UPDATE marketplaceusers
      SET 
        title = NULL,
        firstName = NULL,
        lastName = NULL,
        phoneCode = NULL,
        phoneNumber = NULL,
        phoneCode2 = NULL,
        phoneNumber2 = NULL,
        email = NULL,
        password = NULL,
        image = NULL,
        companyName = NULL,
        companyPhoneCode = NULL,
        companyPhone = NULL,
        nearesCity = NULL,
        creditBalance = 0,
        creditLimit = 0,
        creditLimitBonusTier = 0,
        isMarketPlaceUser = 0,
        isDashUser = 0,
        firstTimeUser = 0,
        isSubscribe = 0,
        isPswUpdateed = 0,
        isActive = 0,
        deletedAt = NOW()
      WHERE id = ?
    `;
    const [updateResult] = await connection.query(updateQuery, [userId]);

    await connection.commit();
    return updateResult;
  } catch (err) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error("❌ Error during rollback in deleteUserAccountDao:", rollbackErr);
      }
    }
    throw err;
  } finally {
    if (connection) {
      connection.release();
    }
  }
};

// Check if a phone number already belongs to another user (across phoneNumber, phoneNumber2, companyPhone)
exports.isPhoneTakenDao = async (userId, phoneNumber) => {
  if (!phoneNumber) return false;
  const raw = String(phoneNumber || "").trim();
  const cleanNum = raw.replace(/[^0-9]/g, "");
  const candidates = new Set([raw, cleanNum]);

  if (cleanNum.length === 9 && cleanNum.startsWith("7")) {
    candidates.add(cleanNum);
    candidates.add("0" + cleanNum);
    candidates.add("+94" + cleanNum);
    candidates.add("94" + cleanNum);
  } else if (cleanNum.length === 10 && cleanNum.startsWith("07")) {
    const suffix = cleanNum.substring(1);
    candidates.add(suffix);
    candidates.add(cleanNum);
    candidates.add("+94" + suffix);
    candidates.add("94" + suffix);
  } else if (cleanNum.length === 11 && cleanNum.startsWith("947")) {
    const suffix = cleanNum.substring(2);
    candidates.add(suffix);
    candidates.add("0" + suffix);
    candidates.add("+" + cleanNum);
    candidates.add(cleanNum);
  }

  const phoneList = Array.from(candidates).filter(Boolean);
  if (phoneList.length === 0) return false;
  const placeholders = phoneList.map(() => "?").join(", ");
  const query = `
    SELECT id FROM marketplaceusers
    WHERE (phoneNumber IN (${placeholders}) OR phoneNumber2 IN (${placeholders}) OR companyPhone IN (${placeholders}))
      AND id != ?
    LIMIT 1
  `;
  const [results] = await db.collectionofficer.promise().query(query, [
    ...phoneList,
    ...phoneList,
    ...phoneList,
    userId,
  ]);
  return results.length > 0;
};

// Check if an NIC already belongs to another user
exports.isNicTakenDao = async (userId, nic) => {
  if (!nic) return false;
  const rawNic = String(nic).trim();
  const upperNic = rawNic.toUpperCase();
  const lowerNic = rawNic.toLowerCase();
  const candidates = [...new Set([rawNic, upperNic, lowerNic])];
  const placeholders = candidates.map(() => "?").join(", ");
  const query = `
    SELECT id FROM marketplaceusers
    WHERE nic IN (${placeholders}) AND id != ?
    LIMIT 1
  `;
  const [results] = await db.collectionofficer.promise().query(query, [...candidates, userId]);
  return results.length > 0;
};

// Check if an email already belongs to another user
exports.isEmailTakenDao = async (userId, email) => {
  if (!email) return false;
  const rawEmail = String(email).trim().toLowerCase();
  const query = `
    SELECT id FROM marketplaceusers
    WHERE LOWER(TRIM(email)) = ? AND id != ?
    LIMIT 1
  `;
  const [results] = await db.collectionofficer.promise().query(query, [rawEmail, userId]);
  return results.length > 0;
};

// Update only the user's phone number (after OTP verification)
exports.updateUserPhoneDao = async (userId, phoneCode, phoneNumber) => {
  const query = `
    UPDATE marketplaceusers
    SET phoneCode = ?, phoneNumber = ?
    WHERE id = ?
  `;
  const [result] = await db.collectionofficer.promise().query(query, [phoneCode, phoneNumber, userId]);
  return result;
};

const toCents = (value) => Math.round((Number(value) || 0) * 100);
const fromCents = (cents) => Number((cents / 100).toFixed(2));
const truncateStr = (value, maxLen) => {
  if (value === undefined || value === null || value === "") return null;
  const s = String(value);
  return s.length > maxLen ? s.slice(0, maxLen) : s;
};
const withSuffix = (base, suffix, maxLen) => {
  if (!base) return null;
  const s = String(base);
  if (s.length + suffix.length <= maxLen) return `${s}${suffix}`;
  return `${s.slice(0, maxLen - suffix.length)}${suffix}`;
};

/**
 * Pure helper to split a wallet credit/recharge transfer into wallettransaction rows.
 * Rules:
 *  - currentBalance < 0 and amount <= |currentBalance| -> 1 row: CLEAR_NEGATIVE
 *  - currentBalance < 0 and amount > |currentBalance|  -> 2 rows: CLEAR_NEGATIVE (to 0) + RECHARGE_BALANCE (remainder)
 *  - currentBalance >= 0                               -> 1 row: RECHARGE_BALANCE
 */
exports.computeWalletTransactionSplits = (currentBalance, transferAmount) => {
  const balanceBeforeCents = toCents(currentBalance);
  const amountCents = toCents(transferAmount);

  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    throw new Error("Transfer amount must be greater than zero");
  }

  const rows = [];
  if (balanceBeforeCents < 0) {
    const dueCents = Math.abs(balanceBeforeCents);
    if (amountCents <= dueCents) {
      rows.push({
        type: "CLEAR_NEGATIVE",
        amount: fromCents(amountCents),
        balanceBefore: fromCents(balanceBeforeCents),
        balanceAfter: fromCents(balanceBeforeCents + amountCents),
      });
    } else {
      const rechargeCents = amountCents - dueCents;
      rows.push({
        type: "CLEAR_NEGATIVE",
        amount: fromCents(dueCents),
        balanceBefore: fromCents(balanceBeforeCents),
        balanceAfter: 0,
      });
      rows.push({
        type: "RECHARGE_BALANCE",
        amount: fromCents(rechargeCents),
        balanceBefore: 0,
        balanceAfter: fromCents(rechargeCents),
      });
    }
  } else {
    rows.push({
      type: "RECHARGE_BALANCE",
      amount: fromCents(amountCents),
      balanceBefore: fromCents(balanceBeforeCents),
      balanceAfter: fromCents(balanceBeforeCents + amountCents),
    });
  }

  const finalBalanceAfter = rows[rows.length - 1].balanceAfter;
  return {
    balanceBefore: fromCents(balanceBeforeCents),
    balanceAfter: finalBalanceAfter,
    rows,
  };
};

// Record a PENDING wallet transaction when a hosted checkout session is initiated
exports.createPendingWalletTransactionDao = async ({
  userId,
  reference,
  checkoutId = null,
  amount,
}) => {
  const [[userRow]] = await db.collectionofficer
    .promise()
    .query("SELECT creditBalance FROM marketplaceusers WHERE id = ?", [userId]);
  const currentBalance = Number(userRow?.creditBalance || 0);
  const initialType = currentBalance < 0 ? "CLEAR_NEGATIVE" : "RECHARGE_BALANCE";

  await db.collectionofficer.promise().query(
    `INSERT INTO wallettransaction (userId, reference, checkoutId, type, status, amount)
     VALUES (?, ?, ?, ?, 'PENDING', ?)`,
    [
      userId,
      truncateStr(reference, 100),
      truncateStr(checkoutId, 100),
      initialType,
      fromCents(toCents(amount)),
    ]
  );
};

// Update user credit balance and record wallettransaction row(s) atomically
exports.updateCreditBalanceDao = async (userId, transferAmount, meta = {}) => {
  const numericAmount = parseFloat(transferAmount);
  if (isNaN(numericAmount) || numericAmount <= 0) {
    throw new Error("Valid positive amount is required");
  }

  const baseRef = truncateStr(meta.reference, 100);
  const baseTxId = truncateStr(meta.transactionId, 64);
  const checkoutId = truncateStr(meta.checkoutId, 100);

  const connection = await db.collectionofficer.promise().getConnection();
  try {
    await connection.beginTransaction();

    // 1. Lock user row to prevent race conditions and read authoritative creditBalance
    const [userRows] = await connection.query(
      "SELECT creditBalance FROM marketplaceusers WHERE id = ? FOR UPDATE",
      [userId]
    );
    if (!userRows || userRows.length === 0) {
      throw new Error("User not found");
    }

    const currentBalance = parseFloat(userRows[0].creditBalance || 0);

    // 2. Database-level idempotency check (prevents double crediting across webhook & syncCheckout)
    const idempotencyConditions = [];
    const idempotencyParams = [];
    if (baseRef) {
      const refRecharge = withSuffix(baseRef, "_RECHARGE", 100);
      idempotencyConditions.push("reference IN (?, ?)");
      idempotencyParams.push(baseRef, refRecharge);
    }
    if (baseTxId) {
      const txRecharge = withSuffix(baseTxId, "_RECHARGE", 64);
      idempotencyConditions.push("transactionId IN (?, ?)");
      idempotencyParams.push(baseTxId, txRecharge);
    }
    if (checkoutId) {
      idempotencyConditions.push("checkoutId = ?");
      idempotencyParams.push(checkoutId);
    }

    if (idempotencyConditions.length > 0) {
      const [existingSucceeded] = await connection.query(
        `SELECT id, type, amount, balanceBefore, balanceAfter
         FROM wallettransaction
         WHERE status = 'SUCCEEDED' AND (${idempotencyConditions.join(" OR ")})
         ORDER BY id ASC`,
        idempotencyParams
      );
      if (existingSucceeded.length > 0) {
        await connection.commit();
        return {
          userId,
          creditBalance: currentBalance,
          balanceBefore: currentBalance,
          balanceAfter: currentBalance,
          transactions: existingSucceeded.map((r) => ({
            id: r.id,
            type: r.type,
            amount: parseFloat(r.amount),
            balanceBefore: parseFloat(r.balanceBefore),
            balanceAfter: parseFloat(r.balanceAfter),
          })),
          duplicate: true,
          affectedRows: 0,
        };
      }
    }

    // 3. Calculate CLEAR_NEGATIVE / RECHARGE_BALANCE split rows
    const { balanceBefore, balanceAfter, rows } =
      exports.computeWalletTransactionSplits(currentBalance, numericAmount);

    // marketplaceusers.creditBalance is decimal(8,2) -> max 999999.99
    if (balanceAfter > 999999.99) {
      throw new Error("Wallet balance limit exceeded (maximum Rs. 999,999.99)");
    }

    // 4. Find an existing PENDING row for this checkout/reference to update in-place
    let pendingRow = null;
    if (baseRef || checkoutId) {
      const pendingConditions = [];
      const pendingParams = [];
      if (baseRef) {
        pendingConditions.push("reference = ?");
        pendingParams.push(baseRef);
      }
      if (checkoutId) {
        pendingConditions.push("checkoutId = ?");
        pendingParams.push(checkoutId);
      }
      const [pendingRows] = await connection.query(
        `SELECT id FROM wallettransaction
         WHERE userId = ? AND status = 'PENDING' AND (${pendingConditions.join(" OR ")})
         ORDER BY id DESC
         LIMIT 1
         FOR UPDATE`,
        [userId, ...pendingParams]
      );
      if (pendingRows.length > 0) {
        pendingRow = pendingRows[0];
      }
    }

    // 5. Persist wallettransaction row(s)
    const savedTransactions = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowRef = i === 0 ? baseRef : withSuffix(baseRef, "_RECHARGE", 100);
      const rowTxId = i === 0 ? baseTxId : withSuffix(baseTxId, "_RECHARGE", 64);

      if (i === 0 && pendingRow) {
        await connection.query(
          `UPDATE wallettransaction
           SET type = ?,
               status = 'SUCCEEDED',
               transactionId = COALESCE(?, transactionId),
               checkoutId = COALESCE(?, checkoutId),
               amount = ?,
               balanceBefore = ?,
               balanceAfter = ?,
               updatedAt = NOW()
           WHERE id = ?`,
          [
            row.type,
            rowTxId,
            checkoutId,
            row.amount,
            row.balanceBefore,
            row.balanceAfter,
            pendingRow.id,
          ]
        );
        savedTransactions.push({ id: pendingRow.id, ...row });
      } else {
        const [insertRes] = await connection.query(
          `INSERT INTO wallettransaction
             (userId, reference, checkoutId, type, status, transactionId, amount, balanceBefore, balanceAfter, updatedAt)
           VALUES (?, ?, ?, ?, 'SUCCEEDED', ?, ?, ?, ?, NOW())`,
          [
            userId,
            rowRef,
            checkoutId,
            row.type,
            rowTxId,
            row.amount,
            row.balanceBefore,
            row.balanceAfter,
          ]
        );
        savedTransactions.push({ id: insertRes.insertId, ...row });
      }
    }

    // 6. Keep marketplaceusers.creditBalance equal to the final wallettransaction.balanceAfter
    const [updateResult] = await connection.query(
      "UPDATE marketplaceusers SET creditBalance = ? WHERE id = ?",
      [balanceAfter, userId]
    );
    if (updateResult.affectedRows === 0) {
      throw new Error("User not found");
    }

    await connection.commit();

    return {
      userId,
      creditBalance: balanceAfter,
      balanceBefore,
      balanceAfter,
      transactions: savedTransactions,
      duplicate: false,
      affectedRows: updateResult.affectedRows,
    };
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
};

// Update user profile image URL
exports.updateProfileImageDao = async (userId, imageUrl) => {
  const query = `
    UPDATE marketplaceusers
    SET image = ?
    WHERE id = ?
  `;
  const [result] = await db.collectionofficer.promise().query(query, [imageUrl, userId]);
  return result;
};

// Check delete account eligibility (credit balance and processing orders)
exports.getDeleteAccountStatusDao = async (userId) => {
  const userQuery = `SELECT creditBalance FROM marketplaceusers WHERE id = ?`;
  const [userResults] = await db.collectionofficer.promise().query(userQuery, [userId]);
  const creditBalance = userResults.length > 0 ? Number(userResults[0].creditBalance || 0) : 0;

  const ordersQuery = `
    SELECT COUNT(o.id) AS processingCount
    FROM orders o
    JOIN processorders po ON po.orderId = o.id
    WHERE o.userId = ?
      AND (po.status IS NULL OR po.status NOT IN ('Delivered', 'Picked up','Return','Return Received','Cancelled'))
  `;
  const [ordersResults] = await db.collectionofficer.promise().query(ordersQuery, [userId]);
  const processingCount = ordersResults.length > 0 ? Number(ordersResults[0].processingCount || 0) : 0;

  return {
    creditBalance,
    hasNegativeCredit: creditBalance < 0,
    processingCount,
    hasProcessingOrders: processingCount > 0,
  };
};


exports.getDeliveryEligibilityDao = async (userId) => {
  const deliveredQuery = `
    SELECT COUNT(*) AS deliveredCount
    FROM orders o
    JOIN processorders po ON po.orderId = o.id
    WHERE o.userId = ? AND po.status = 'Delivered'
    LIMIT 1
  `;
  const [[deliveredResult]] = await db.collectionofficer
    .promise()
    .query(deliveredQuery, [userId]);

  const userQuery = `
    SELECT nearesCity AS nearestCity
    FROM marketplaceusers
    WHERE id = ?
  `;
  const [[userResult]] = await db.collectionofficer
    .promise()
    .query(userQuery, [userId]);

  return {
    hasDeliveredOrder: Number(deliveredResult?.deliveredCount || 0) > 0,
    nearestCity: userResult?.nearestCity || null,
  };
};
