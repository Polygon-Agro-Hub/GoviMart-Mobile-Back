const db = require("../startup/database");

exports.getProductsByCategoryDao = (
  category,
  search,
  buyerType = "Retail",
  includeDisabled = false,
) => {
  return new Promise((resolve, reject) => {
    const hasSearch = Boolean(search && search.trim() !== "");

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
        IF(m.isEnable = 1, 1, 0) AS isEnable,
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
    `;

    const params = [buyerType || "Retail"];

    if (!includeDisabled) {
      sql += ` AND m.isEnable = 1`;
    }

    if (category && !hasSearch) {
      const categoryMap = {
        Vegetables: ["Vegetables", "Mushrooms"],
        Cereals: ["Cereals", "Legumes", "Pulses", "Grain"],
        Fruits: ["Fruit"],
        Fruit: ["Fruit"],
      };
      const categories = categoryMap[category] || [category];
      sql += ` AND c.category IN (${categories.map(() => "?").join(", ")})`;
      params.push(...categories);
    }

    if (hasSearch) {
      sql += ` AND (m.displayName LIKE ? OR m.tags LIKE ?)`;
      const searchParam = `%${search.trim()}%`;
      params.push(searchParam, searchParam);
    }

    sql += ` ORDER BY m.displayName ASC`;

    db.collectionofficer.query(sql, params, (err, results) => {
      if (err) return reject(err);

      const formattedResults = results.map((item) => {
        const normalPrice = parseFloat(item.normalPrice);
        const discountedPrice = parseFloat(item.discountedPrice);
        let discountPercentage = null;

        if (normalPrice > 0 && discountedPrice > 0 && normalPrice > discountedPrice) {
          const discount = ((normalPrice - discountedPrice) / normalPrice) * 100;
          discountPercentage = Math.round(discount * 100) / 100;
        }

        return {
          ...item,
          discountedPrice: !isNaN(discountedPrice)
            ? discountedPrice
            : item.discountedPrice,
          discount: discountPercentage,
        };
      });

      resolve(formattedResults);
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
        AND mp.isValid = 1
        AND mp.useOfPack = 'Main'
        AND dp.id IS NOT NULL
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
        useOfPack,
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
 * Given an array of main package IDs, returns a map:
 *   { [mainId]: [{ id, name, price, description, image, packageType, endDate, totalItems, items }] }
 * Only returns Add-on packages that are Enabled, isValid = 1, and useOfPack = 'Add-on'.
 */
exports.getAddOnsForPackagesDao = (mainPackageIds) => {
  return new Promise((resolve, reject) => {
    const cleanIds = [
      ...new Set(
        (Array.isArray(mainPackageIds) ? mainPackageIds : [])
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    ];

    if (cleanIds.length === 0) {
      return resolve({});
    }

    const placeholders = cleanIds.map(() => "?").join(", ");
    const addOnSql = `
      SELECT
        pa.mainId,
        mp.id,
        mp.displayName AS name,
        mp.image,
        mp.description,
        COALESCE(mp.packageFee, 0) AS price,
        mp.packageType,
        DATE_FORMAT(mp.endDate, '%Y-%m-%d') AS endDate
      FROM packageaddon pa
      INNER JOIN marketplacepackages mp ON mp.id = pa.subId
      WHERE pa.mainId IN (${placeholders})
        AND mp.status = 'Enabled'
        AND mp.isValid = 1
        AND mp.useOfPack = 'Add-on'
      ORDER BY pa.id ASC, mp.displayName ASC
    `;

    db.collectionofficer.query(addOnSql, cleanIds, (err, addOnRows) => {
      if (err) return reject(err);
      if (!addOnRows || addOnRows.length === 0) {
        return resolve({});
      }

      const addOnIds = [
        ...new Set(addOnRows.map((row) => Number(row.id)).filter(Boolean)),
      ];
      const itemPlaceholders = addOnIds.map(() => "?").join(", ");
      const itemsSql = `
        SELECT
          pd.packageId,
          pd.productTypeId,
          pt.typeName AS name,
          pd.qty AS count
        FROM packagedetails pd
        INNER JOIN producttypes pt ON pt.id = pd.productTypeId
        WHERE pd.packageId IN (${itemPlaceholders})
        ORDER BY pd.id ASC
      `;

      const savingsSql = `
        SELECT
          df.packageId,
          COALESCE(SUM((COALESCE(mi.discountedPrice, 0) * COALESCE(dfi.qty, 0)) - (COALESCE(mi.pkgBasePrice, 0) * COALESCE(dfi.qty, 0))), 0) AS savings
        FROM definepackage df
        INNER JOIN (
          SELECT packageId, MAX(createdAt) AS max_createdAt
          FROM definepackage
          WHERE packageId IN (${itemPlaceholders})
          GROUP BY packageId
        ) df_latest ON df.packageId = df_latest.packageId AND df.createdAt = df_latest.max_createdAt
        INNER JOIN definepackageitems dfi ON df.id = dfi.definePackageId
        INNER JOIN marketplaceitems mi ON mi.id = dfi.productId
        WHERE df.packageId IN (${itemPlaceholders})
        GROUP BY df.packageId
      `;

      Promise.all([
        new Promise((res, rej) => {
          db.collectionofficer.query(itemsSql, addOnIds, (itemErr, itemRows) => {
            if (itemErr) return rej(itemErr);
            res(itemRows || []);
          });
        }),
        new Promise((res, rej) => {
          db.collectionofficer.query(
            savingsSql,
            [...addOnIds, ...addOnIds],
            (savErr, savRows) => {
              if (savErr) return rej(savErr);
              res(savRows || []);
            },
          );
        }),
      ])
        .then(([itemRows, savRows]) => {
          const itemsByPkg = {};
          for (const item of itemRows) {
            const pkgId = Number(item.packageId);
            if (!itemsByPkg[pkgId]) itemsByPkg[pkgId] = [];
            itemsByPkg[pkgId].push({
              productTypeId:
                item.productTypeId != null ? Number(item.productTypeId) : null,
              name: item.name,
              count: Number(item.count) || 1,
            });
          }

          const savingsByPkg = {};
          for (const row of savRows) {
            const pkgId = Number(row.packageId);
            const val = Number(row.savings) || 0;
            savingsByPkg[pkgId] = val > 0 ? Math.round(val * 100) / 100 : 0;
          }

          const result = {};
          for (const row of addOnRows) {
            const mainId = Number(row.mainId);
            const subId = Number(row.id);
            const items = itemsByPkg[subId] || [];
            const totalItems = items.reduce((sum, it) => sum + (it.count || 0), 0);
            const savings = savingsByPkg[subId] || 0;

            if (!result[mainId]) result[mainId] = [];
            if (result[mainId].some((existing) => existing.id === subId)) continue;

            result[mainId].push({
              id: subId,
              name: row.name,
              price: Number(row.price) || 0,
              savings,
              description: row.description || "",
              image: row.image || null,
              packageType: row.packageType || null,
              endDate: row.endDate || null,
              totalItems: totalItems || 1,
              items,
            });
          }

          resolve(result);
        })
        .catch(reject);
    });
  });
};

exports.getPackageAddonsByMainIdDao = (mainId) => {
  return new Promise((resolve, reject) => {
    const sql = `
      SELECT
        pa.id AS addonId,
        pa.mainId,
        pa.subId,
        mp.id,
        mp.displayName,
        mp.image,
        mp.description,
        mp.packageType,
        mp.useOfPack,
        COALESCE(mp.packageFee, 0) AS packageFee,
        COALESCE(mp.quarterlyPrice, 0) AS quarterlyPrice,
        COALESCE(mp.halfYearPrice, 0) AS halfYearPrice,
        COALESCE(mp.annualPrice, 0) AS annualPrice,
        (COALESCE(mp.productPrice, 0) + COALESCE(mp.packingFee, 0) + COALESCE(mp.serviceFee, 0)) AS subTotal,
        DATE_FORMAT(mp.startDate, '%Y-%m-%d') AS startDate,
        DATE_FORMAT(mp.endDate, '%Y-%m-%d') AS endDate
      FROM packageaddon pa
      INNER JOIN marketplacepackages mp ON pa.subId = mp.id
      WHERE pa.mainId = ?
        AND mp.status = 'Enabled'
        AND mp.isValid = 1
        AND mp.useOfPack = 'Add-on'
      ORDER BY mp.displayName ASC
    `;
    db.collectionofficer.query(sql, [mainId], (err, results) => {
      if (err) {
        reject(err);
      } else {
        resolve(results || []);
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

