const db = require("../startup/database");

exports.getProductsByCategoryDao = (category, search, buyerType = "Retail") => {
  return new Promise((resolve, reject) => {
    let sql = `
      SELECT 
        m.id,
        m.displayName,
        m.normalPrice,
        m.discountedPrice,
        m.discount,
        m.pkgBasePrice,
        m.comPrice,
        m.promo,
        m.unitType,
        m.startValue,
        m.changeby,
        m.maxQuantity,
        m.displayType,
        m.tags,
        v.varietyNameEnglish,
        v.varietyNameSinhala,
        v.varietyNameTamil,
        v.image,
        v.bgColor,
        c.cropNameEnglish,
        c.cropNameSinhala,
        c.cropNameTamil,
        c.category
      FROM marketplaceitems m
      JOIN plant_care.cropvariety v ON m.varietyId = v.id
      JOIN plant_care.cropgroup c ON v.cropGroupId = c.id
      WHERE LOWER(m.category) = LOWER(?)
        AND m.isEnable = 1
    `;

    const params = [buyerType || "Retail"];

    if (category && (!search || search.trim() === "")) {
      let categoryCondition = "";

      if (category === "Vegetables") {
        categoryCondition = ` AND c.category IN (?, ?)`;
        params.push("Vegetables", "Mushrooms");
      } else if (category === "Cereals") {
        categoryCondition = ` AND c.category IN (?, ?, ?, ?)`;
        params.push("Cereals", "Legumes", "Pulses", "Grain");
      } else if (category === "Spices") {
        categoryCondition = ` AND c.category = ?`;
        params.push("Spices");
      } else if (category === "Fruits" || category === "Fruit") {
        categoryCondition = ` AND c.category = ?`;
        params.push("Fruit");
      } else {
        // For any other category, use exact match
        categoryCondition = ` AND c.category = ?`;
        params.push(category);
      }

      sql += categoryCondition;
    }

    // Add search condition if search is provided
    if (search && search.trim() !== "") {
      sql += ` AND (m.displayName LIKE ? OR m.tags LIKE ?)`;
      const searchParam = `%${search.trim()}%`;
      params.push(searchParam, searchParam);
    }

    sql += ` ORDER BY m.displayName ASC`;

    db.collectionofficer.query(sql, params, (err, results) => {
      if (err) {
        reject(err);
      } else {
        // Format the results to handle discount price formatting and calculate discount percentage
        const formattedResults = results.map((item) => {
          // Calculate discount percentage using numeric float parsing (avoiding string comparison)
          let discountPercentage = null;
          const normalPrice = parseFloat(item.normalPrice);
          const discountedPrice = parseFloat(item.discountedPrice);

          if (
            !isNaN(normalPrice) &&
            !isNaN(discountedPrice) &&
            normalPrice > 0 &&
            discountedPrice > 0 &&
            normalPrice > discountedPrice
          ) {
            const discount =
              ((normalPrice - discountedPrice) / normalPrice) * 100;
            // Format percentage: if whole number, show as integer; if decimal, show with decimals
            discountPercentage =
              discount % 1 === 0
                ? Math.round(discount)
                : Math.round(discount * 100) / 100;
          }

          const parsedDiscounted = parseFloat(item.discountedPrice);
          return {
            ...item,
            discountedPrice:
              !isNaN(parsedDiscounted)
                ? parsedDiscounted % 1 === 0
                  ? parseInt(parsedDiscounted, 10)
                  : parsedDiscounted
                : item.discountedPrice,
            discount: discountPercentage,
          };
        });
        resolve(formattedResults);
      }
    });
  });
};

exports.getAllSlidesDao = () => {
  return new Promise((resolve, reject) => {
    db.collectionofficer.query(
      "SELECT * FROM banners ORDER BY COALESCE(indexId, 999999) ASC, createdAt DESC",
      (err, results) => {
        if (err) return reject(err);
        resolve(results);
      },
    );
  });
};

// Updated DAO Function for Wholesale
exports.getProductsByCategoryDaoWholesale = (category, search) => {
  return exports.getProductsByCategoryDao(category, search, "Wholesale");
};

exports.getAllProductDao = (search) => {
  return new Promise((resolve, reject) => {
    let sql = `
        SELECT mp.id, mp.displayName, mp.image, COALESCE(mp.packageFee, 0) AS subTotal,
               COALESCE(mp.quarterlyPrice, 0) AS quarterlyPrice,
               COALESCE(mp.halfYearPrice, 0) AS halfYearPrice,
               COALESCE(mp.annualPrice, 0) AS annualPrice,
               mp.packageType, DATE_FORMAT(mp.endDate, '%Y-%m-%d') AS endDate
        FROM marketplacepackages mp
        LEFT JOIN definepackage dp ON mp.id = dp.packageId
        WHERE mp.status = 'Enabled' 
        AND mp.isValid = 1 AND dp.id IS NOT NULL
        `;

    const params = [];

    if (search && search.trim() !== "") {
      sql += ` AND mp.displayName LIKE ?`;
      params.push(`%${search.trim()}%`);
    }

    sql += ` 
    GROUP BY mp.id, mp.displayName, mp.image, mp.packageFee, mp.quarterlyPrice, mp.halfYearPrice, mp.annualPrice, mp.packageType, mp.endDate
    ORDER BY mp.displayName ASC`;

    db.collectionofficer.query(sql, params, (err, results) => {
      if (err) {
        reject(err);
      } else {
        resolve(results);
      }
    });
  });
};

/**
 * Given arrays of marketplace item IDs and package IDs,
 * returns a map of id → boolean indicating whether each is still available.
 */
exports.checkAvailabilityDao = (productIds, packageIds) => {
  return new Promise((resolve, reject) => {
    const result = { products: {}, packages: {} };
    let pending = 0;

    const done = (err) => {
      if (err) return reject(err);
      pending -= 1;
      if (pending === 0) resolve(result);
    };

    // Check products (marketplaceitems table — only isEnable = 1 count as available)
    if (productIds && productIds.length > 0) {
      pending += 1;
      const placeholders = productIds.map(() => "?").join(", ");
      const sql = `SELECT id FROM marketplaceitems WHERE id IN (${placeholders}) AND isEnable = 1`;
      db.collectionofficer.query(sql, productIds, (err, rows) => {
        if (err) return done(err);
        const existingIds = new Set(rows.map((r) => Number(r.id)));
        productIds.forEach((id) => {
          result.products[id] = existingIds.has(Number(id));
        });
        done(null);
      });
    }

    // Check packages (marketplacepackages — only Enabled + isValid ones count as available)
    if (packageIds && packageIds.length > 0) {
      pending += 1;
      const placeholders = packageIds.map(() => "?").join(", ");
      const sql = `SELECT id FROM marketplacepackages WHERE id IN (${placeholders}) AND status = 'Enabled' AND isValid = 1`;
      db.collectionofficer.query(sql, packageIds, (err, rows) => {
        if (err) return done(err);
        const existingIds = new Set(rows.map((r) => Number(r.id)));
        packageIds.forEach((id) => {
          result.packages[id] = existingIds.has(Number(id));
        });
        done(null);
      });
    }

    // Both arrays empty — resolve immediately
    if (pending === 0) resolve(result);
  });
};
exports.getAllPackageItemsDao = (packageId) => {
  return new Promise((resolve, reject) => {
    const sql = `
        SELECT
            pd.id,
            pd.packageId,
            pd.qty AS quantity,
            pt.typeName AS displayName,
            pt.typeName AS itemName,
            pd.productTypeId
        FROM packagedetails pd
        LEFT JOIN producttypes pt ON pt.id = pd.productTypeId
        WHERE pd.packageId = ?
        ORDER BY pt.typeName ASC;
        `;
    db.collectionofficer.query(sql, [packageId], (err, results) => {
      if (err) {
        reject(err);
      } else {
        resolve(results);
      }
    });
  });
};

exports.getPackageDetailsByIdDao = (packageId) => {
  return new Promise((resolve, reject) => {
    const sql = `
      SELECT
        id,
        displayName,
        image,
        description,
        packageType,
        DATE_FORMAT(startDate, '%Y-%m-%d') AS startDate,
        DATE_FORMAT(endDate, '%Y-%m-%d') AS endDate,
        COALESCE(packageFee, 0) AS packageFee,
        COALESCE(quarterlyPrice, 0) AS quarterlyPrice,
        COALESCE(halfYearPrice, 0) AS halfYearPrice,
        COALESCE(annualPrice, 0) AS annualPrice,
        (productPrice + packingFee + serviceFee) AS subTotal
      FROM marketplacepackages
      WHERE id = ?
    `;
    db.collectionofficer.query(sql, [packageId], (err, results) => {
      if (err) {
        reject(err);
      } else {
        resolve(results[0] || null);
      }
    });
  });
};

/**
 * Get products filtered by productTypeId using producttypes table
 */
exports.getProductsByProductTypeDao = (productTypeId, buyerType = "Retail") => {
  return new Promise((resolve, reject) => {
    const sql = `
      SELECT 
        m.id,
        m.displayName,
        m.normalPrice,
        m.discountedPrice,
        m.discount,
        m.pkgBasePrice,
        m.comPrice,
        m.promo,
        m.unitType,
        m.startValue,
        m.changeby,
        m.maxQuantity,
        m.displayType,
        m.tags,
        m.isEnable,
        m.category AS marketplaceCategory,
        m.productTypeId,
        pt.id AS typeId,
        pt.typeName AS productTypeName,
        pt.shortCode AS productTypeShortCode,
        v.varietyNameEnglish,
        v.image,
        c.cropNameEnglish,
        c.category
      FROM marketplaceitems m
      INNER JOIN producttypes pt ON m.productTypeId = pt.id
      LEFT JOIN plant_care.cropvariety v ON m.varietyId = v.id
      LEFT JOIN plant_care.cropgroup c ON v.cropGroupId = c.id
      WHERE (m.productTypeId = ? OR pt.typeName = ? OR pt.shortCode = ?)
        AND (m.isEnable = 1 OR m.isEnable IS NULL)
        AND LOWER(m.category) = LOWER(?)
      ORDER BY m.displayName ASC
    `;
    db.collectionofficer.query(
      sql,
      [productTypeId, productTypeId, productTypeId, buyerType || "Retail"],
      (err, results) => {
        if (err) return reject(err);
        resolve(results || []);
      }
    );
  });
};

/**
 * Get all product types from producttypes table
 */
exports.getProductTypesDao = () => {
  return new Promise((resolve, reject) => {
    const sql = `SELECT id, typeName, shortCode FROM producttypes ORDER BY id ASC`;
    db.collectionofficer.query(sql, [], (err, results) => {
      if (err) return reject(err);
      resolve(results || []);
    });
  });
};

/**
 * Enabled marketplace items that belong to a product type.
 * Used by the package "what's included" popup.
 */
exports.getEnabledItemsByProductTypeDao = (productTypeId, buyerType = "Retail") => {
  return new Promise((resolve, reject) => {
    const sql = `
      SELECT
        m.id,
        m.displayName
      FROM marketplaceitems m
      WHERE m.productTypeId = ?
        AND LOWER(m.category) = LOWER(?)
      ORDER BY m.displayName ASC
    `;
    db.collectionofficer.query(
      sql,
      [productTypeId, buyerType || "Retail"],
      (err, results) => {
        if (err) return reject(err);

        // remove duplicate display names
        const seen = new Set();
        const unique = (results || []).filter((r) => {
          const key = String(r.displayName || "").trim().toLowerCase();
          if (!key || seen.has(key)) return false;
          seen.add(key);
          return true;
        });

        resolve(unique);
      },
    );
  });
};

