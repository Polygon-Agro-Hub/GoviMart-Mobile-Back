const db = require("../startup/database");
const { getRemainingPackingTarget } = require("./packing-target.dao");
const { markNotificationDispatched } = require("../services/notification-cache");
const { recordDispatchedNotificationDao } = require("./notification.dao");
const {
    ensureProcessOrderQrCodeWithTransaction,
    progressRecurringSubscriptionOnConfirmWithTransaction,
    isSubscriptionOrdType,
} = require("./order.dao");

const orderDao = require("./order.dao");

// ============================================================================
// NOTES
//  - total / fullTotal / discount / couponValue / deliveryCharge live ONLY on
//    `processorders`. Nothing in this file reads/writes them on `orders`.
//  - orderadditionalitems is matched only by proOrderId (no oai.orderId).
// ============================================================================

const round2 = (n) => Number((Number(n) || 0).toFixed(2));

// Fixed service fee for orders with orders.orderApp = 'Dash' AND orders.isPackage = 0.
// It is ADDED on top of the delivery charge (keep in sync with the app).
const DASH_SERVICE_FEE = 180;

/**
 * Card / online order? Credit-only and cash(+credit) orders return false.
 */
const isCardPayment = (paymentMethod, isPaid) => {
    const m = (paymentMethod || "").trim().toLowerCase();
    const paid = isPaid === 1 || isPaid === true || String(isPaid) === "1";
    if (m.includes("card") || m.includes("payhere") || m.includes("online"))
        return true;
    return (
        paid && !m.includes("cash") && !m.includes("cod") && !m.includes("credit")
    );
};

/**
 * Adds `change` to marketplaceusers.creditBalance (inside the transaction).
 * A negative change is capped at the available balance, so the confirm never
 * fails and the balance never goes below 0.
 * Returns the part that could NOT be taken from credit (the shortfall).
 */
const applyCreditChange = async (q, userId, change) => {
    if (!userId || !change) return 0;
    let applied = change;
    let shortfall = 0;

    if (change < 0) {
        const rows = await q(
            "SELECT creditBalance FROM marketplaceusers WHERE id = ? FOR UPDATE",
            [userId],
        );
        const available = Math.max(0, parseFloat(rows[0]?.creditBalance) || 0);
        const take = Math.min(available, Math.abs(change));
        shortfall = round2(Math.abs(change) - take);
        applied = -take;
    }

    if (applied !== 0) {
        await q(
            "UPDATE marketplaceusers SET creditBalance = creditBalance + ? WHERE id = ?",
            [applied, userId],
        );
        const balRows = await q(
            "SELECT creditBalance FROM marketplaceusers WHERE id = ? LIMIT 1",
            [userId],
        );

    }
    return shortfall;
};

/**
 * Works out how the credit balance and the credit/card columns must change when
 * the order is accepted and the final total differs from the old total.
 *
 *  Card (+ Credit): creditBalance += oldFullTotal - newFullTotal
 *                   (total reduced -> refunded to credit, total increased -> taken, capped at balance)
 *  Credit only    : the reduced price is added back to creditBalance
 *                   (paid by Polygon Wallet = creditPaid, or amount when creditPaid is 0)
 *  Cash (+ Credit): only credit already used can be over-applied -> excess is added back
 *
 * Returns the new creditPaid and the creditBalance change (+ add / - take).
 */
const settleCredit = ({
    paymentMethod,
    isPaid,
    creditPaid,
    moneyPaid = 0,
    amount,
    oldFullTotal,
    newFullTotal,
}) => {
    const m = (paymentMethod || "").trim().toLowerCase();
    // Whole order was placed with credit balance (no card money, credit covers the old total)
    const fullyByCredit =
        creditPaid > 0 && moneyPaid <= 0 && creditPaid >= oldFullTotal - 0.01;
    const isCreditOnly =
        fullyByCredit ||
        (m.includes("credit") &&
            !m.includes("cash") &&
            !m.includes("cod") &&
            !isCardPayment(paymentMethod, isPaid));
    const isCard = !isCreditOnly && isCardPayment(paymentMethod, isPaid);

    let newCreditPaid;
    let creditChange;

    const wasPaid = Number(isPaid) === 1 || isPaid === true;

    if (isCard) {
        newCreditPaid = Math.min(creditPaid, newFullTotal);
        if (wasPaid) {
            creditChange = oldFullTotal - newFullTotal;
        } else {
            // Unpaid card order: previous oldFullTotal was never paid,
            // and the full new balance was just paid via card gateway.
            creditChange = 0;
        }
    } else if (isCreditOnly) {
        const paidByCredit =
            creditPaid > 0 ? creditPaid : amount > 0 ? amount : oldFullTotal;
        newCreditPaid = Math.min(paidByCredit, newFullTotal);
        creditChange = paidByCredit - newCreditPaid; // refund only when the price was reduced
    } else {
        newCreditPaid = Math.min(creditPaid, newFullTotal);
        creditChange = creditPaid - newCreditPaid;
    }

    return {
        isCard,
        isCreditOnly,
        newCreditPaid: round2(newCreditPaid),
        creditChange: round2(creditChange),
    };
};

/**
 * Fetch full package review data for an order or process order.
 * Includes orderpackage instances, orderpackageitems, prevdefineproduct baselines,
 * lock status (isLock), and scheduling info.
 */
exports.getOrderPackageReviewDao = (orderIdOrProcessOrderId, userId) => {
    return new Promise((resolve, reject) => {
        if (!orderIdOrProcessOrderId || !userId) {
            return reject(new Error("orderId and userId are required"));
        }

        // 1. Resolve order and processorder
        const orderSql = `
            SELECT 
                o.id AS actualOrderId,
                o.userId,
                o.delivaryMethod,
                o.orderApp,
                o.isPackage,
                COALESCE(po.deliveryCharge, 0) AS deliveryCharge,
                o.sheduleTime,
                o.sheduleType,
                po.id AS processOrderId,
                po.invNo,
                po.amount,
                po.creditPaid,
                po.moneyPaid,
                po.paymentMethod,
                po.isPaid,
                po.status,
                po.isFinalized,
                po.isConfirmed,
                COALESCE(po.isCoupon, 0) AS isCoupon,
                po.couponType,
                COALESCE(po.couponValue, 0) AS couponValue,
                po.packagePackStatus,
                po.sheduleDate AS processScheduleDate,
                po.sheduleDate AS sheduleDate
            FROM processorders po
            INNER JOIN orders o ON po.orderId = o.id
            WHERE (po.id = ? OR o.id = ?) AND o.userId = ?
            ORDER BY po.id DESC
            LIMIT 1
        `;

        db.collectionofficer.query(
            orderSql,
            [orderIdOrProcessOrderId, orderIdOrProcessOrderId, userId],
            async (err, orderRows) => {
                if (err) return reject(err);
                if (!orderRows || orderRows.length === 0) {
                    return resolve(null);
                }

                const orderInfo = orderRows[0];
                const actualOrderId = orderInfo.actualOrderId;
                const processOrderId = orderInfo.processOrderId;

                try {
                    // 2. Fetch packages for this process order (orderpackage)
                    const packagesSql = `
                        SELECT 
                            op.id AS orderPackageId,
                            op.orderId AS processOrderId,
                            op.packageId,
                            op.packingStatus,
                            COALESCE(op.isLock, 0) AS isLock,
                            op.qty,
                            op.createdAt,
                            mp.displayName AS packageName,
                            mp.image AS packageImage,
                            mp.description AS packageDescription,
                            mp.packageType,
                            mp.productPrice AS unitPrice,
                            mp.packingFee,
                            mp.serviceFee,
                            mp.packageFee AS packageTotalUnit ,
                            (mp.productPrice + mp.packingFee + mp.serviceFee) AS packagenoramlUnit,
                            dfp.price AS definePackagePrice,
                            GREATEST(COALESCE(dfp.price, mp.productPrice) - mp.productPrice, 0) AS discountPerUnit
                        FROM orderpackage op
                        INNER JOIN marketplacepackages mp ON op.packageId = mp.id
                        LEFT JOIN (
                            SELECT d.packageId, MAX(d.price) AS price
                            FROM definepackage d
                            INNER JOIN (
                                SELECT packageId, MAX(createdAt) AS max_createdAt
                                FROM definepackage
                                GROUP BY packageId
                            ) l ON d.packageId = l.packageId AND d.createdAt = l.max_createdAt
                            GROUP BY d.packageId
                        ) dfp ON dfp.packageId = op.packageId
                        WHERE op.orderId = ?
                    `;

                    const packages = await new Promise((res, rej) => {
                        db.collectionofficer.query(packagesSql, [processOrderId], (e, r) =>
                            e ? rej(e) : res(r || []),
                        );
                    });

                    if (packages.length === 0) {
                        const emptySlots = await exports.getPackingSlotAvailabilityDao(
                            orderInfo.sheduleDate || orderInfo.processScheduleDate,
                            processOrderId,
                        );
                        return resolve({
                            orderInfo,
                            packages: [],
                            additionalItems: [],
                            packingSlots: emptySlots,
                        });
                    }

                    const orderPackageIds = packages.map((p) => p.orderPackageId);
                    const packageIds = Array.from(
                        new Set(packages.map((p) => p.packageId)),
                    );
                    const placeholders = orderPackageIds.map(() => "?").join(", ");
                    const pkgPlaceholders = packageIds.map(() => "?").join(", ");

                    // 3. Active package items (orderpackageitems)
                    const itemsSql = `
                        SELECT 
                            opi.id AS itemId,
                            opi.orderPackageId,
                            COALESCE(opi.productType, mi.productTypeId) AS productType,
                            COALESCE(opi.productType, mi.productTypeId, pt.id) AS productTypeId,
                            opi.productId,
                            opi.packId,
                            opi.qty,
                            opi.price,
                            opi.isPacked,
                            opi.packingTime,
                            mi.displayName AS productName,
                            mi.normalPrice AS baseUnitPrice,
                            mi.discountedPrice,
                            mi.unitType,
                            mi.startValue,
                            mi.changeby AS step,
                            cv.image AS productImage,
                            pt.typeName AS productTypeName,
                            pt.shortCode AS productTypeShortCode,
                            COALESCE(pt.typeName, cg.category, mi.category, 'Package Item') AS categoryName
                        FROM orderpackageitems opi
                        LEFT JOIN marketplaceitems mi ON opi.productId = mi.id
                        LEFT JOIN producttypes pt ON COALESCE(opi.productType, mi.productTypeId) = pt.id
                        LEFT JOIN plant_care.cropvariety cv ON mi.varietyId = cv.id
                        LEFT JOIN plant_care.cropgroup cg ON cv.cropGroupId = cg.id
                        WHERE opi.orderPackageId IN (${placeholders})
                    `;

                    // 3b. Default items from latest definepackage (fallback for Todo packages)
                    const defineItemsSql = `
                        SELECT 
                            dfi.id AS itemId,
                            df.packageId,
                            dfi.productType,
                            COALESCE(dfi.productType, pt.id) AS productTypeId,
                            dfi.productId,
                            dfi.qty,
                            dfi.price AS definePrice,
                            ROUND(dfi.price / NULLIF(dfi.qty, 0), 4) AS baseUnitPrice,
                            NULL AS discountedPrice,
                            mi.displayName AS productName,
                            mi.normalPrice,
                            mi.unitType,
                            mi.startValue,
                            mi.changeby AS step,
                            cv.image AS productImage,
                            pt.typeName AS productTypeName,
                            pt.shortCode AS productTypeShortCode,
                            COALESCE(pt.typeName, cg.category, mi.category, 'Package Item') AS categoryName
                        FROM definepackage df
                        INNER JOIN (
                            SELECT packageId, MAX(createdAt) AS max_createdAt
                            FROM definepackage
                            WHERE packageId IN (${pkgPlaceholders})
                            GROUP BY packageId
                        ) df_latest ON df.packageId = df_latest.packageId AND df.createdAt = df_latest.max_createdAt
                        INNER JOIN definepackageitems dfi ON df.id = dfi.definePackageId
                        LEFT JOIN producttypes pt ON pt.id = dfi.productType
                        LEFT JOIN marketplaceitems mi ON mi.id = dfi.productId
                        LEFT JOIN plant_care.cropvariety cv ON mi.varietyId = cv.id
                        LEFT JOIN plant_care.cropgroup cg ON cv.cropGroupId = cg.id
                        WHERE df.packageId IN (${pkgPlaceholders})
                          AND (mi.id IS NULL OR mi.category = 'Retail')
                    `;

                    // 4. Baseline products (prevdefineproduct)
                    const baselineSql = `
                        SELECT 
                            pdp.id AS baselineId,
                            pdp.orderPackageId,
                            pdp.replceId,
                            COALESCE(pdp.productType, mi.productTypeId) AS productType,
                            COALESCE(pdp.productType, mi.productTypeId, pt.id) AS productTypeId,
                            pdp.productId,
                            pdp.qty,
                            pdp.price,
                            mi.displayName AS productName,
                            mi.normalPrice AS baseUnitPrice,
                            mi.discountedPrice,
                            mi.unitType,
                            mi.startValue,
                            mi.changeby AS step,
                            cv.image AS productImage,
                            pt.typeName AS productTypeName,
                            pt.shortCode AS productTypeShortCode,
                            COALESCE(pt.typeName, cg.category, mi.category, 'Baseline Item') AS categoryName
                        FROM prevdefineproduct pdp
                        LEFT JOIN marketplaceitems mi ON pdp.productId = mi.id
                        LEFT JOIN producttypes pt ON COALESCE(pdp.productType, mi.productTypeId) = pt.id
                        LEFT JOIN plant_care.cropvariety cv ON mi.varietyId = cv.id
                        LEFT JOIN plant_care.cropgroup cg ON cv.cropGroupId = cg.id
                        WHERE pdp.orderPackageId IN (${placeholders})
                    `;

                    // 5. Additional items (orderadditionalitems)
                    const additionalSql = `
                        SELECT 
                            oai.id,
                            oai.proOrderId,
                            oai.productId,
                            oai.qty,
                            oai.unit,
                            oai.normalPrice,
                            oai.price,
                            oai.discount,
                            mi.displayName AS productName,
                            mi.unitType,
                            mi.startValue,
                            mi.changeby,
                            mi.normalPrice AS perKgNormalPrice,
                            mi.discountedPrice AS perKgDiscountedPrice,
                            cv.image AS productImage
                        FROM orderadditionalitems oai
                        LEFT JOIN marketplaceitems mi ON oai.productId = mi.id
                        LEFT JOIN plant_care.cropvariety cv ON mi.varietyId = cv.id
                        WHERE oai.proOrderId = ?
                    `;

                    // 6. User's excludelist for warning badges
                    const excludeSql = `
                        SELECT 
                            MPI.id AS productId,
                            MPI.displayName AS productName
                        FROM excludelist XL
                        JOIN marketplaceitems MPI ON XL.mpItemId = MPI.id
                        WHERE XL.userId = ? 
                            AND MPI.category = 'Retail'
                    `;

                    const [
                        items,
                        defineItems,
                        baselineItems,
                        additionalItems,
                        excludeRows,
                    ] = await Promise.all([
                        new Promise((res, rej) =>
                            db.collectionofficer.query(itemsSql, orderPackageIds, (e, r) =>
                                e ? rej(e) : res(r || []),
                            ),
                        ),
                        new Promise((res, rej) =>
                            db.collectionofficer.query(
                                defineItemsSql,
                                [...packageIds, ...packageIds],
                                (e, r) => (e ? rej(e) : res(r || [])),
                            ),
                        ),
                        new Promise((res, rej) =>
                            db.collectionofficer.query(
                                baselineSql,
                                orderPackageIds,
                                (e, r) => (e ? rej(e) : res(r || [])),
                            ),
                        ),
                        new Promise((res, rej) =>
                            db.collectionofficer.query(
                                additionalSql,
                                [processOrderId],
                                (e, r) => (e ? rej(e) : res(r || [])),
                            ),
                        ),
                        new Promise((res, rej) =>
                            db.collectionofficer.query(excludeSql, [userId], (e, r) =>
                                e ? rej(e) : res(r || []),
                            ),
                        ),
                    ]);

                    const excludedProductIds = new Set(
                        (excludeRows || []).map((x) => Number(x.productId)),
                    );

                    // Assemble packages with nested items and baselines
                    const structuredPackages = packages.map((pkg) => {
                        let pkgItems = items.filter(
                            (i) => i.orderPackageId === pkg.orderPackageId,
                        );
                        let pkgBaselines = baselineItems.filter(
                            (b) => b.orderPackageId === pkg.orderPackageId,
                        );

                        // Fallback to definepackageitems if orderpackageitems is empty (Todo packages)
                        if (pkgItems.length === 0) {
                            const fallbackItems = defineItems.filter(
                                (d) => d.packageId === pkg.packageId,
                            );
                            pkgItems = fallbackItems.map((d) => ({
                                ...d,
                                orderPackageId: pkg.orderPackageId,
                                price: d.definePrice,
                            }));
                            if (pkgBaselines.length === 0) {
                                pkgBaselines = fallbackItems.map((d) => ({
                                    baselineId: d.itemId,
                                    orderPackageId: pkg.orderPackageId,
                                    replceId: d.itemId,
                                    productType: d.productType,
                                    productTypeId: d.productTypeId,
                                    productId: d.productId,
                                    qty: d.qty,
                                    price: d.definePrice,
                                    productName: d.productName,
                                    baseUnitPrice: d.baseUnitPrice,
                                    discountedPrice: null,
                                    unitType: d.unitType,
                                    startValue: d.startValue,
                                    step: d.step,
                                    productImage: d.productImage,
                                    productTypeName: d.productTypeName,
                                    productTypeShortCode: d.productTypeShortCode,
                                    categoryName: d.categoryName,
                                }));
                            }
                        }

                        // Sequential category numbering
                        const catIndex = {};
                        pkgItems.forEach((it) => {
                            const rawCat = it.categoryName || "Package Item";
                            catIndex[rawCat] = (catIndex[rawCat] || 0) + 1;
                            it.categoryName = `${rawCat} (${catIndex[rawCat]})`;
                        });

                        // excludedWarning if product is on user's exclude list
                        pkgItems.forEach((it) => {
                            if (excludedProductIds.has(Number(it.productId))) {
                                it.excludedWarning = `You marked ${it.productName} as an exclude product for your packages. Please Change Product if you don't need this.`;
                            }
                        });

                        const enrichedItems = pkgItems.map((item) => {
                            // Match baseline by replceId first, then productId.
                            const baseline =
                                pkgBaselines.find(
                                    (b) => b.replceId != null && b.replceId === item.itemId,
                                ) || pkgBaselines.find((b) => b.productId === item.productId);

                            const isReplaced =
                                baseline &&
                                baseline !== item &&
                                baseline.productId != null &&
                                item.productId != null &&
                                baseline.productId !== item.productId;

                            return {
                                ...item,
                                isReplaced: !!isReplaced,
                                originalProduct:
                                    isReplaced && baseline
                                        ? {
                                            id: baseline.productId,
                                            itemId:
                                                baseline.replceId || baseline.itemId || item.itemId,
                                            productId: baseline.productId,
                                            name: baseline.productName,
                                            image: baseline.productImage,
                                            price: baseline.price || baseline.baseUnitPrice,
                                            quantity: baseline.qty,
                                            unit: "kg",
                                            category: baseline.categoryName || item.categoryName,
                                        }
                                        : null,
                            };
                        });

                        return {
                            ...pkg,
                            items: enrichedItems,
                            baselineProducts: pkgBaselines,
                        };
                    });

                    // 7. Packing slot availability
                    const packingSlots = await exports.getPackingSlotAvailabilityDao(
                        orderInfo.sheduleDate || orderInfo.processScheduleDate,
                        processOrderId,
                    );

                    resolve({
                        orderInfo,
                        packages: structuredPackages,
                        additionalItems,
                        packingSlots,
                    });
                } catch (queryErr) {
                    reject(queryErr);
                }
            },
        );
    });
};

/**
 * Replace a product within an orderpackage (updates orderpackageitems).
 */
exports.replacePackageItemDao = ({
    orderPackageId,
    userId,
    replceId,
    newProductId,
    productType,
    newQty,
    newPrice,
}) => {
    return new Promise((resolve, reject) => {
        db.collectionofficer.getConnection((connErr, connection) => {
            if (connErr) return reject(connErr);

            connection.beginTransaction(async (txErr) => {
                if (txErr) {
                    connection.release();
                    return reject(txErr);
                }

                try {
                    // 1. Verify lock status on orderpackage
                    const [pkgRows] = await new Promise((res, rej) => {
                        connection.query(
                            "SELECT id, isLock, packingStatus FROM orderpackage WHERE id = ? FOR UPDATE",
                            [orderPackageId],
                            (e, r) => (e ? rej(e) : res([r])),
                        );
                    });

                    if (!pkgRows || pkgRows.length === 0) {
                        throw new Error("Order package not found");
                    }

                    if (pkgRows[0].isLock === 1) {
                        throw new Error(
                            "Package is locked for editing. Packing has commenced or review period expired.",
                        );
                    }

                    // 2. Update orderpackageitems row directly
                    if (replceId) {
                        const updateItemSql = `
                            UPDATE orderpackageitems 
                            SET productId = ?, productType = COALESCE(?, productType), qty = ?, price = ?
                            WHERE id = ? AND orderPackageId = ?
                        `;
                        await new Promise((res, rej) => {
                            connection.query(
                                updateItemSql,
                                [
                                    newProductId,
                                    productType,
                                    newQty,
                                    newPrice,
                                    replceId,
                                    orderPackageId,
                                ],
                                (e, r) => (e ? rej(e) : res(r)),
                            );
                        });
                    }

                    connection.commit((commitErr) => {
                        if (commitErr) {
                            return connection.rollback(() => {
                                connection.release();
                                reject(commitErr);
                            });
                        }
                        connection.release();
                        resolve({
                            status: true,
                            message: "Package item replaced successfully",
                        });
                    });
                } catch (err) {
                    connection.rollback(() => {
                        connection.release();
                        reject(err);
                    });
                }
            });
        });
    });
};

/**
 * Reset a package item back to its default baseline state (from prevdefineproduct)
 */
exports.resetPackageItemDao = ({
    orderPackageId,
    userId,
    replceId,
    originalBaselineId,
}) => {
    return new Promise((resolve, reject) => {
        db.collectionofficer.getConnection((connErr, connection) => {
            if (connErr) return reject(connErr);

            connection.beginTransaction(async (txErr) => {
                if (txErr) {
                    connection.release();
                    return reject(txErr);
                }

                try {
                    // 1. Check lock
                    const [pkgRows] = await new Promise((res, rej) => {
                        connection.query(
                            "SELECT id, isLock FROM orderpackage WHERE id = ? FOR UPDATE",
                            [orderPackageId],
                            (e, r) => (e ? rej(e) : res([r])),
                        );
                    });

                    if (!pkgRows || pkgRows.length === 0 || pkgRows[0].isLock === 1) {
                        throw new Error("Package is locked or not found");
                    }

                    // 2. Fetch baseline data
                    const baselineSql = `
                        SELECT productId, productType, qty, price 
                        FROM prevdefineproduct 
                        WHERE (id = ? OR replceId = ?) AND orderPackageId = ?
                        LIMIT 1
                    `;
                    const baselines = await new Promise((res, rej) => {
                        connection.query(
                            baselineSql,
                            [originalBaselineId || 0, replceId || 0, orderPackageId],
                            (e, r) => (e ? rej(e) : res(r || [])),
                        );
                    });

                    if (baselines.length > 0) {
                        const base = baselines[0];
                        const restoreSql = `
                            UPDATE orderpackageitems
                            SET productId = ?, productType = ?, qty = ?, price = ?
                            WHERE id = ? AND orderPackageId = ?
                        `;
                        await new Promise((res, rej) => {
                            connection.query(
                                restoreSql,
                                [
                                    base.productId,
                                    base.productType,
                                    base.qty,
                                    base.price,
                                    replceId,
                                    orderPackageId,
                                ],
                                (e, r) => (e ? rej(e) : res(r)),
                            );
                        });
                    }

                    connection.commit((commitErr) => {
                        if (commitErr) {
                            return connection.rollback(() => {
                                connection.release();
                                reject(commitErr);
                            });
                        }
                        connection.release();
                        resolve({
                            status: true,
                            message: "Package item reset to original baseline successfully",
                        });
                    });
                } catch (err) {
                    connection.rollback(() => {
                        connection.release();
                        reject(err);
                    });
                }
            });
        });
    });
};

/**
 * Finalize/confirm package review:
 *  0. Sync orderpackageitems (+ baseline in prevdefineproduct) from payload / define defaults
 *  1. Batch replacements (only for packages NOT already synced from the payload)
 *  2. Delete removed ala carte rows
 *  2b. UPDATE edited EXISTING ala carte rows by id
 *  3. Insert / merge newly added ala carte items
 *  3c. Refresh all ala carte rows with live prices
 *  3d. Save the price change of each package in orderpackage.reviewValue
 *  4. Lock packages
 *  5. Schedule date (shifted by the number of "Package Finalization Review" reminders)
 *       1 notification row  -> no change
 *       2 notification rows -> sheduleDate + 1 day
 *       3 notification rows -> sheduleDate + 2 days
 *  6. Totals on processorders (fullTotal, total, discount, + amount/moneyPaid for card)
 *  7. Credit balance (card orders): creditBalance += oldFullTotal - newFullTotal (capped at 0)
 * Relies on helpers defined elsewhere in this DAO file: db, round2,
 * settleCredit, applyCreditChange.
 */
exports.confirmPackageReviewDao = ({
    orderId,
    processOrderId,
    userId,
    lockNow = false,
    additionalAmount = 0,
    newScheduleDate = null,
    paymentMethod = null,
    isPaid = null,
    newTotal = null,
    creditToAdd = 0,
    replacements = [],
    additionalItems = [],
    updatedAdditionalItems = [],
    deletedAdditionalItemIds = [],
    packages = [],
    packageReviewValues = [],
}) => {
    return new Promise((resolve, reject) => {
        db.collectionofficer.getConnection((connErr, connection) => {
            if (connErr) {
                console.error(
                    "❌ [confirmPackageReviewDao] DB Connection Error:",
                    connErr,
                );
                return reject(connErr);
            }

            const q = (sql, params = []) =>
                new Promise((res, rej) =>
                    connection.query(sql, params, (e, r) => (e ? rej(e) : res(r || []))),
                );

            connection.beginTransaction(async (txErr) => {
                if (txErr) {
                    connection.release();
                    return reject(txErr);
                }

                try {
                    // -1. Resolve real ids
                    const idRows = await q(
                        `SELECT
                            po.id AS processOrderId,
                            po.orderId AS actualOrderId,
                            po.paymentMethod,
                            po.isPaid,
                            po.amount,
                            po.moneyPaid,
                            po.creditPaid,
                            o.userId
                         FROM processorders po
                         INNER JOIN orders o ON po.orderId = o.id
                         WHERE ${processOrderId ? "po.id = ?" : "o.id = ?"}
                           AND o.userId = ?
                         ORDER BY po.id DESC
                         LIMIT 1`,
                        [processOrderId || orderId, userId],
                    );
                    if (idRows.length === 0) {
                        throw new Error(
                            "Order not found. Please reload the review screen and try again.",
                        );
                    }
                    const matchedOrder = idRows[0];
                    const realProcessOrderId = matchedOrder.processOrderId;
                    const realOrderId = matchedOrder.actualOrderId;
                    const targetUserId = matchedOrder.userId || userId;

                    // -1b. Snapshot from processorders (locked)
                    const orderRows = await q(
                        `SELECT total, fullTotal, discount, couponValue, deliveryCharge,
                                isConfirmed, isFinalized
                         FROM processorders
                         WHERE id = ?
                         FOR UPDATE`,
                        [realProcessOrderId],
                    );
                    if (orderRows.length === 0) {
                        throw new Error(
                            "Order not found. Please reload the review screen and try again.",
                        );
                    }
                    const orderSnap = orderRows[0];

                    // A finalized review order can never be reviewed again
                    if (Number(orderSnap.isFinalized) === 1) {
                        throw new Error(
                            "This order package review has already been finalized.",
                        );
                    }

                    const alacartDiscountSql = `
                        SELECT COALESCE(SUM(discount), 0) AS totalDiscount
                        FROM orderadditionalitems
                        WHERE proOrderId = ?
                    `;
                    const beforeDiscRows = await q(alacartDiscountSql, [
                        realProcessOrderId,
                    ]);
                    const oldAlacartDiscount =
                        parseFloat(beforeDiscRows[0]?.totalDiscount) || 0;

                    // 0. orderpackage rows from DB
                    const dbPackages = await q(
                        `SELECT op.id AS orderPackageId, op.packageId, op.qty, op.packingStatus
                         FROM orderpackage op
                         WHERE op.orderId = ?`,
                        [realProcessOrderId],
                    );

                    if (
                        dbPackages.length === 0 &&
                        Array.isArray(packages) &&
                        packages.length > 0
                    ) {
                        throw new Error(
                            "Package data has changed for this order. Please reload the review screen and try again.",
                        );
                    }

                    const syncedFromPayload = new Set();

                    for (const dbPkg of dbPackages) {
                        const targetPkgDbId = dbPkg.orderPackageId;
                        if (!targetPkgDbId) continue;

                        let pkgItems = [];
                        let fromPayload = false;
                        if (Array.isArray(packages)) {
                            const matched = packages.find(
                                (p) =>
                                    Number(p.orderPackageId) === Number(targetPkgDbId) ||
                                    Number(p.packageId) === Number(dbPkg.packageId),
                            );
                            if (
                                matched &&
                                Array.isArray(matched.items) &&
                                matched.items.length > 0
                            ) {
                                pkgItems = matched.items;
                                fromPayload = true;
                            }
                        }

                        if (pkgItems.length === 0 && dbPkg.packageId) {
                            pkgItems = await q(
                                `SELECT dfi.productType, dfi.productId, dfi.qty, dfi.price
                                 FROM definepackage df
                                 INNER JOIN (
                                     SELECT packageId, MAX(createdAt) AS max_createdAt
                                     FROM definepackage
                                     WHERE packageId = ?
                                     GROUP BY packageId
                                 ) df_latest ON df.packageId = df_latest.packageId AND df.createdAt = df_latest.max_createdAt
                                 INNER JOIN definepackageitems dfi ON df.id = dfi.definePackageId
                                 WHERE df.packageId = ?`,
                                [dbPkg.packageId, dbPkg.packageId],
                            );
                        }

                        if (pkgItems.length > 0) {
                            await q(
                                "DELETE FROM orderpackageitems WHERE orderPackageId = ?",
                                [targetPkgDbId],
                            );

                            for (const item of pkgItems) {
                                const prodId = item.productId
                                    ? parseInt(Number(item.productId), 10)
                                    : null;
                                if (!prodId) continue;

                                let finalProductType = null;
                                if (
                                    item.productType != null &&
                                    !isNaN(Number(item.productType)) &&
                                    Number(item.productType) > 0
                                ) {
                                    finalProductType = parseInt(Number(item.productType), 10);
                                }
                                if (!finalProductType) {
                                    const ptRows = await q(
                                        "SELECT productTypeId FROM marketplaceitems WHERE id = ? LIMIT 1",
                                        [prodId],
                                    );
                                    if (ptRows[0] && ptRows[0].productTypeId) {
                                        finalProductType = ptRows[0].productTypeId;
                                    }
                                }

                                const qty =
                                    item.qty != null && !isNaN(Number(item.qty))
                                        ? parseFloat(Number(item.qty).toFixed(3))
                                        : 1.0;
                                const price =
                                    item.price != null && !isNaN(Number(item.price))
                                        ? parseFloat(Number(item.price).toFixed(2))
                                        : 0.0;

                                const insertRes = await q(
                                    `INSERT INTO orderpackageitems (orderPackageId, productType, productId, qty, price, isPacked, packingTime, createdAt)
                                     VALUES (?, ?, ?, ?, ?, 0, NULL, NOW())`,
                                    [targetPkgDbId, finalProductType, prodId, qty, price],
                                );

                                await q(
                                    `INSERT INTO prevdefineproduct (orderPackageId, replceId, productType, productId, qty, price)
                                     VALUES (?, ?, ?, ?, ?, ?)`,
                                    [
                                        targetPkgDbId,
                                        insertRes.insertId,
                                        finalProductType,
                                        prodId,
                                        qty,
                                        price,
                                    ],
                                );
                            }

                            if (fromPayload) syncedFromPayload.add(Number(targetPkgDbId));
                        }

                        await q(
                            "UPDATE orderpackage SET packingStatus = 'Dispatch', isLock = 1 WHERE id = ?",
                            [targetPkgDbId],
                        );
                    }

                    // 1. Replacements (only packages not synced from payload)
                    if (Array.isArray(replacements) && replacements.length > 0) {
                        const validPkgIds = new Set(
                            dbPackages.map((p) => Number(p.orderPackageId)),
                        );

                        for (const rep of replacements) {
                            const {
                                orderPackageId,
                                replceId,
                                newProductId,
                                productType,
                                newQty,
                                newPrice,
                            } = rep;

                            if (
                                !orderPackageId ||
                                !newProductId ||
                                !validPkgIds.has(Number(orderPackageId))
                            )
                                continue;
                            if (syncedFromPayload.has(Number(orderPackageId))) continue;

                            let targetReplceId = replceId;
                            let targetProductType = productType;

                            const matchingItems = await q(
                                "SELECT id, productType FROM orderpackageitems WHERE orderPackageId = ? AND (id = ? OR productId = ?) LIMIT 1",
                                [orderPackageId, replceId || 0, replceId || 0],
                            );
                            if (matchingItems.length > 0) {
                                targetReplceId = matchingItems[0].id;
                                if (!targetProductType)
                                    targetProductType = matchingItems[0].productType;
                            }

                            if (targetReplceId) {
                                await q(
                                    `UPDATE orderpackageitems
                                     SET productId = ?, productType = COALESCE(?, productType), qty = ?, price = ?
                                     WHERE id = ? AND orderPackageId = ?`,
                                    [
                                        newProductId,
                                        targetProductType,
                                        newQty,
                                        newPrice,
                                        targetReplceId,
                                        orderPackageId,
                                    ],
                                );
                            }
                        }
                    }

                    // 2. Delete removed ala carte rows
                    if (
                        Array.isArray(deletedAdditionalItemIds) &&
                        deletedAdditionalItemIds.length > 0
                    ) {
                        const validDeleteIds = deletedAdditionalItemIds
                            .map((id) => Number(id))
                            .filter((id) => !isNaN(id) && id > 0);

                        if (validDeleteIds.length > 0) {
                            await q(
                                `DELETE FROM orderadditionalitems WHERE id IN (?) AND proOrderId = ?`,
                                [validDeleteIds, realProcessOrderId],
                            );
                        }
                    }

                    // 2b. Update edited existing ala carte rows
                    if (
                        Array.isArray(updatedAdditionalItems) &&
                        updatedAdditionalItems.length > 0
                    ) {
                        for (const u of updatedAdditionalItems) {
                            const rowId = Number(u.id);
                            const qty = parseFloat(u.qty);
                            if (!rowId || isNaN(qty) || qty <= 0) continue;

                            const unit =
                                String(u.unit || "kg").toLowerCase() === "g" ? "g" : "kg";

                            const rows = await q(
                                `SELECT id, productId
                                 FROM orderadditionalitems
                                 WHERE id = ? AND proOrderId = ?
                                 LIMIT 1
                                 FOR UPDATE`,
                                [rowId, realProcessOrderId],
                            );
                            if (rows.length === 0) continue;

                            const miRows = await q(
                                "SELECT normalPrice, discountedPrice FROM marketplaceitems WHERE id = ? LIMIT 1",
                                [rows[0].productId],
                            );
                            const perKgNormal = miRows.length
                                ? parseFloat(miRows[0].normalPrice) || 0
                                : 0;
                            const perKgDiscounted = miRows.length
                                ? parseFloat(miRows[0].discountedPrice) || 0
                                : 0;
                            const perKgEffective =
                                perKgDiscounted > 0 ? perKgDiscounted : perKgNormal;
                            const kg = unit === "g" ? qty / 1000 : qty;

                            let normalPrice, price, discount;
                            if (perKgNormal > 0) {
                                normalPrice = round2(perKgNormal * kg);
                                price = round2(perKgEffective * kg);
                                discount = round2(Math.max(0, normalPrice - price));
                            } else {
                                normalPrice = round2(u.price);
                                price = normalPrice;
                                discount = 0;
                            }

                            await q(
                                `UPDATE orderadditionalitems
                                 SET qty = ?, unit = ?, normalPrice = ?, price = ?, discount = ?
                                 WHERE id = ?`,
                                [qty, unit, normalPrice, price, discount, rowId],
                            );
                        }
                    }

                    // 3. Newly added ala carte items (one row per productId)
                    if (Array.isArray(additionalItems) && additionalItems.length > 0) {
                        const toGrams = (qty, unit) => {
                            const n = Number(qty) || 0;
                            return String(unit || "kg").toLowerCase() === "g" ? n : n * 1000;
                        };
                        const fromGrams = (grams, unit) =>
                            String(unit || "kg").toLowerCase() === "g"
                                ? Math.round(grams)
                                : Number((grams / 1000).toFixed(3));

                        const mergedItems = new Map();
                        for (const item of additionalItems) {
                            const pid = Number(item.productId);
                            if (!pid) continue;
                            const grams = toGrams(item.qty, item.unit);
                            const ex = mergedItems.get(pid);
                            if (ex) {
                                ex.grams += grams;
                                ex.payloadPrice += Number(item.price) || 0;
                            } else {
                                mergedItems.set(pid, {
                                    productId: pid,
                                    grams,
                                    unit: item.unit || "kg",
                                    payloadPrice: Number(item.price) || 0,
                                });
                            }
                        }

                        for (const m of mergedItems.values()) {
                            const miRows = await q(
                                "SELECT normalPrice, discountedPrice FROM marketplaceitems WHERE id = ? LIMIT 1",
                                [m.productId],
                            );
                            const perKgNormal = miRows.length
                                ? parseFloat(miRows[0].normalPrice) || 0
                                : 0;
                            const perKgDiscounted = miRows.length
                                ? parseFloat(miRows[0].discountedPrice) || 0
                                : 0;
                            const perKgEffective =
                                perKgDiscounted > 0 ? perKgDiscounted : perKgNormal;
                            const hasMarketPrice = perKgNormal > 0;

                            const calcLine = (grams) => {
                                const kg = grams / 1000;
                                const normalPrice = round2(perKgNormal * kg);
                                const price = round2(perKgEffective * kg);
                                return {
                                    normalPrice,
                                    price,
                                    discount: round2(Math.max(0, normalPrice - price)),
                                };
                            };

                            const existingRows = await q(
                                `SELECT id, qty, unit, price
                                 FROM orderadditionalitems
                                 WHERE productId = ? AND proOrderId = ?
                                 ORDER BY id ASC
                                 LIMIT 1
                                 FOR UPDATE`,
                                [m.productId, realProcessOrderId],
                            );

                            if (existingRows.length > 0) {
                                const ex = existingRows[0];
                                const totalGrams = toGrams(ex.qty, ex.unit) + m.grams;
                                const newQty = fromGrams(totalGrams, ex.unit);

                                let line;
                                if (hasMarketPrice) {
                                    line = calcLine(totalGrams);
                                } else {
                                    const sum = round2(
                                        (parseFloat(ex.price) || 0) + m.payloadPrice,
                                    );
                                    line = { normalPrice: sum, price: sum, discount: 0 };
                                }

                                await q(
                                    `UPDATE orderadditionalitems
                                     SET qty = ?, normalPrice = ?, price = ?, discount = ?
                                     WHERE id = ?`,
                                    [newQty, line.normalPrice, line.price, line.discount, ex.id],
                                );
                            } else {
                                let line;
                                if (hasMarketPrice) {
                                    line = calcLine(m.grams);
                                } else {
                                    const p = round2(m.payloadPrice);
                                    line = { normalPrice: p, price: p, discount: 0 };
                                }

                                await q(
                                    `INSERT INTO orderadditionalitems (proOrderId, productId, qty, unit, normalPrice, price, discount)
                                     VALUES (?, ?, ?, ?, ?, ?, ?)`,
                                    [
                                        realProcessOrderId,
                                        m.productId,
                                        fromGrams(m.grams, m.unit),
                                        m.unit,
                                        line.normalPrice,
                                        line.price,
                                        line.discount,
                                    ],
                                );
                            }
                        }
                    }

                    // 3c. Refresh ALL ala carte rows with today's live prices
                    const allAlaCarteRows = await q(
                        `SELECT oai.id, oai.qty, oai.unit,
                                mi.normalPrice AS perKgNormal, mi.discountedPrice AS perKgDiscounted
                         FROM orderadditionalitems oai
                         JOIN marketplaceitems mi ON oai.productId = mi.id
                         WHERE oai.proOrderId = ?`,
                        [realProcessOrderId],
                    );
                    for (const row of allAlaCarteRows) {
                        const qty = parseFloat(row.qty) || 0;
                        const unit =
                            String(row.unit || "kg").toLowerCase() === "g" ? "g" : "kg";
                        const perKgNormal = parseFloat(row.perKgNormal) || 0;
                        const perKgDiscounted = parseFloat(row.perKgDiscounted) || 0;
                        const perKgEffective =
                            perKgDiscounted > 0 ? perKgDiscounted : perKgNormal;
                        const kg = unit === "g" ? qty / 1000 : qty;

                        if (perKgNormal > 0) {
                            const normalPrice = round2(perKgNormal * kg);
                            const price = round2(perKgEffective * kg);
                            const discount = round2(Math.max(0, normalPrice - price));
                            await q(
                                `UPDATE orderadditionalitems SET normalPrice = ?, price = ?, discount = ? WHERE id = ?`,
                                [normalPrice, price, discount, row.id],
                            );
                        }
                    }

                    // 3d. Save the price change of each package on orderpackage.reviewValue
                    //     0 = no change, +300 = price increased, -200 = price reduced.
                    //     Only packages that belong to THIS order are touched.
                    //     Old app versions send nothing -> column is left unchanged.
                    if (
                        Array.isArray(packageReviewValues) &&
                        packageReviewValues.length > 0
                    ) {
                        const validReviewPkgIds = new Set(
                            dbPackages.map((p) => Number(p.orderPackageId)),
                        );

                        for (const rv of packageReviewValues) {
                            const opId = Number(rv.orderPackageId);
                            const rawValue = Number(rv.reviewValue);
                            if (!opId || isNaN(rawValue)) continue;
                            if (!validReviewPkgIds.has(opId)) continue;

                            await q(
                                "UPDATE orderpackage SET reviewValue = ? WHERE id = ? AND orderId = ?",
                                [round2(rawValue), opId, realProcessOrderId],
                            );
                        }
                    }

                    // 4. Lock all packages
                    await q(
                        "UPDATE orderpackage SET packingStatus = 'Dispatch', isLock = 1 WHERE orderId = ? OR orderId = ?",
                        [realProcessOrderId, realOrderId],
                    );

                    // 5. Schedule date
                    const reminderRows = await q(
                        `SELECT COUNT(*) AS cnt
                         FROM ordernotfication
                         WHERE orderId = ? AND Title = 'Package Finalization Review'`,
                        [realProcessOrderId],
                    );
                    const reminderCount = parseInt(reminderRows[0]?.cnt, 10) || 0;
                    const extraDays = Math.min(Math.max(reminderCount - 1, 0), 2);

                    if (newScheduleDate) {
                        await q(
                            "UPDATE processorders SET sheduleDate = DATE_ADD(?, INTERVAL ? DAY) WHERE id = ?",
                            [new Date(newScheduleDate), extraDays, realProcessOrderId],
                        );
                    } else if (extraDays > 0) {
                        await q(
                            "UPDATE processorders SET sheduleDate = DATE_ADD(sheduleDate, INTERVAL ? DAY) WHERE id = ?",
                            [extraDays, realProcessOrderId],
                        );
                    }

                    // 6. Totals (processorders only)
                    const parsedNewTotal = newTotal != null ? parseFloat(newTotal) : null;
                    const parsedAdditional = parseFloat(additionalAmount) || 0;

                    // app's newTotal has NO coupon -> subtract it here
                    const couponValue = parseFloat(orderSnap.couponValue) || 0;
                    const netNewTotal =
                        parsedNewTotal != null && !isNaN(parsedNewTotal)
                            ? round2(Math.max(0, parsedNewTotal - couponValue))
                            : null;

                    const afterDiscRows = await q(alacartDiscountSql, [
                        realProcessOrderId,
                    ]);
                    const newAlacartDiscount =
                        parseFloat(afterDiscRows[0]?.totalDiscount) || 0;

                    const oldOrderDiscount = parseFloat(orderSnap.discount) || 0;
                    const newOrderDiscount = round2(
                        Math.max(
                            0,
                            oldOrderDiscount + (newAlacartDiscount - oldAlacartDiscount),
                        ),
                    );

                    const oldFullTotal = parseFloat(orderSnap.fullTotal) || 0;
                    let newFullTotal = null;
                    if (netNewTotal != null) newFullTotal = netNewTotal;
                    else if (parsedAdditional > 0)
                        newFullTotal = round2(oldFullTotal + parsedAdditional);

                    const finalFullTotal =
                        newFullTotal != null ? newFullTotal : oldFullTotal;
                    const finalTotal =
                        newFullTotal != null
                            ? round2(newFullTotal + newOrderDiscount)
                            : parseFloat(orderSnap.total) || 0;

                    const settle =
                        newFullTotal != null
                            ? settleCredit({
                                paymentMethod: matchedOrder.paymentMethod || paymentMethod,
                                isPaid: matchedOrder.isPaid,
                                creditPaid: parseFloat(matchedOrder.creditPaid) || 0,
                                moneyPaid: parseFloat(matchedOrder.moneyPaid) || 0,
                                amount: parseFloat(matchedOrder.amount) || 0,
                                oldFullTotal,
                                newFullTotal,
                            })
                            : null;
                    const creditPaid = settle
                        ? settle.newCreditPaid
                        : parseFloat(matchedOrder.creditPaid) || 0;

                    // Detect a payment that was just completed through the gateway.
                    // The app only sends isPaid = 1 after the gateway succeeded (or when
                    // nothing is due), so combine it with the DB state:
                    //   A) card order that was NOT paid yet (isPaid = 0) -> full amount paid now
                    //   B) order already paid (card or 100% credit) + extra amount -> extra paid now
                    const reqIsPaid = Number(isPaid) === 1 || isPaid === true;
                    const wasPaid = Number(matchedOrder.isPaid) === 1;
                    const pmLower = String(matchedOrder.paymentMethod || paymentMethod || "")
                        .trim()
                        .toLowerCase();
                    const isCashMethod = /cash|cod/.test(pmLower);
                    const isCardMethod = /card|payhere|online/.test(pmLower);

                    const paidUnpaidCardNow =
                        reqIsPaid && !wasPaid && isCardMethod && !isCashMethod;
                    const paidExtraNow =
                        reqIsPaid && wasPaid && !isCashMethod && parsedAdditional > 0.005;
                    const gatewayPaidNow = paidUnpaidCardNow || paidExtraNow;

                    // REVIEW step flags: isFinalized = 1, isConfirmed = 0
                    if (gatewayPaidNow) {
                        // isPaid = 1 and moneyPaid = amount - creditPaid
                        const newAmount = finalFullTotal;
                        const newMoneyPaid = round2(Math.max(0, newAmount - creditPaid));
                        await q(
                            `UPDATE processorders
                             SET amount = ?, moneyPaid = ?, creditPaid = ?, fullTotal = ?, total = ?, discount = ?,
                                 isPaid = 1, isFinalized = 1
                             WHERE id = ?`,
                            [
                                newAmount,
                                newMoneyPaid,
                                creditPaid,
                                finalFullTotal,
                                finalTotal,
                                newOrderDiscount,
                                realProcessOrderId,
                            ],
                        );
                    } else if (settle && settle.isCard) {
                        const newAmount = finalFullTotal;
                        const newMoneyPaid = round2(Math.max(0, newAmount - creditPaid));
                        await q(
                            `UPDATE processorders
                             SET amount = ?, moneyPaid = ?, creditPaid = ?, fullTotal = ?, total = ?, discount = ?,
                                 isPaid = 1, isFinalized = 1
                             WHERE id = ?`,
                            [
                                newAmount,
                                newMoneyPaid,
                                creditPaid,
                                finalFullTotal,
                                finalTotal,
                                newOrderDiscount,
                                realProcessOrderId,
                            ],
                        );
                    } else if (settle && settle.isCreditOnly) {
                        // 100% credit order, no gateway payment: paid amount follows the total
                        const newAmount = finalFullTotal;
                        await q(
                            `UPDATE processorders
                             SET amount = ?, creditPaid = ?, fullTotal = ?, total = ?, discount = ?,
                                 isFinalized = 1
                             WHERE id = ?`,
                            [
                                newAmount,
                                creditPaid,
                                finalFullTotal,
                                finalTotal,
                                newOrderDiscount,
                                realProcessOrderId,
                            ],
                        );
                    } else {
                        await q(
                            `UPDATE processorders
                             SET creditPaid = ?, fullTotal = ?, total = ?, discount = ?,
                                 isFinalized = 1
                             WHERE id = ?`,
                            [
                                creditPaid,
                                finalFullTotal,
                                finalTotal,
                                newOrderDiscount,
                                realProcessOrderId,
                            ],
                        );
                    }

                    // 7. Credit balance
                    const creditChange = settle ? settle.creditChange : 0;
                    const shortfall = await applyCreditChange(
                        q,
                        targetUserId,
                        creditChange,
                    );

                    connection.commit((commitErr) => {
                        if (commitErr) {
                            return connection.rollback(() => {
                                connection.release();
                                reject(commitErr);
                            });
                        }
                        connection.release();
                        resolve({
                            status: true,
                            message: "Package review finalized successfully",
                            creditShortfall: shortfall,
                        });
                    });
                } catch (err) {
                    console.error(
                        "❌ [confirmPackageReviewDao] Execution Error (Rolling back):",
                        err,
                    );
                    connection.rollback(() => {
                        connection.release();
                        reject(err);
                    });
                }
            });
        });
    });
};

/**
 * Fetch latest packing target limit, count accepted orders for the date,
 * and check reminder history for an order.
 *
 * Returns:
 *  - unreadReminderDays : unread notification rows (max 3)   -> used for the "3 reminders used" screen
 *  - reminderCount      : TOTAL "Package Finalization Review" rows (read + unread, 1..3)
 *                         -> used for the schedule date shift
 *                            1 row  = date unchanged
 *                            2 rows = date + 1 day
 *                            3 rows = date + 2 days
 *
 * Never rejects: resolves safe defaults on error.
 */
exports.getPackingSlotAvailabilityDao = (targetDate, processOrderId) => {
    return new Promise(async (resolve) => {
        try {
            let dateToUse = targetDate;
            if (!dateToUse && processOrderId) {
                const poRows = await new Promise((res) => {
                    db.collectionofficer.query(
                        "SELECT sheduleDate FROM processorders WHERE id = ? LIMIT 1",
                        [processOrderId],
                        (err, rows) => res(rows || []),
                    );
                });
                if (poRows.length > 0 && poRows[0].sheduleDate) {
                    dateToUse = poRows[0].sheduleDate;
                }
            }

            const targetInfo = await getRemainingPackingTarget(dateToUse);

            // Unread reminder notification count
            let unreadReminderDays = 1;
            // Total "Package Finalization Review" reminders (read or unread)
            let reminderCount = 1;

            if (processOrderId) {
                const notifSql = `
                    SELECT COUNT(*) AS unreadCount 
                    FROM ordernotfication 
                    WHERE orderId = ? AND isRead = 0
                `;
                const notifRows = await new Promise((res) => {
                    db.collectionofficer.query(
                        notifSql,
                        [processOrderId],
                        (err, rows) => {
                            if (err) return res([]);
                            res(rows || []);
                        },
                    );
                });
                if (notifRows.length > 0 && notifRows[0].unreadCount > 0) {
                    unreadReminderDays = Math.min(
                        3,
                        parseInt(notifRows[0].unreadCount, 10) || 1,
                    );
                }

                const countRows = await new Promise((res) => {
                    db.collectionofficer.query(
                        `SELECT COUNT(*) AS cnt
                         FROM ordernotfication
                         WHERE orderId = ? AND Title = 'Package Finalization Review'`,
                        [processOrderId],
                        (err, rows) => {
                            if (err) return res([]);
                            res(rows || []);
                        },
                    );
                });
                reminderCount = Math.min(
                    3,
                    Math.max(1, parseInt(countRows[0]?.cnt, 10) || 1),
                );
            }

            const remaining = targetInfo.remaining;
            const availableSlots = remaining;
            const isLimitReached = remaining <= 0 || unreadReminderDays >= 3;

            resolve({
                targetLimit: targetInfo.packingTargetLimit,
                acceptedOrdersCount: targetInfo.confirmOrders,
                availableSlots,
                remaining,
                isLimitReached,
                unreadReminderDays,
                reminderCount,
                scheduleDate: targetInfo.sheduleDate,
                additionalItems: targetInfo.additionalItems,
                packageFinalizeImdt: targetInfo.packageFinalizeImdt,
                packageReview: targetInfo.packageReview,
                confirmOrders: targetInfo.confirmOrders,
            });
        } catch (err) {
            console.error("❌ [getPackingSlotAvailabilityDao] Error:", err);
            resolve({
                targetLimit: 50,
                acceptedOrdersCount: 0,
                availableSlots: 50,
                remaining: 50,
                isLimitReached: false,
                unreadReminderDays: 1,
                reminderCount: 1,
                scheduleDate: targetDate || new Date().toISOString().split("T")[0],
            });
        }
    });
};

exports.getRemainingPackingTarget = getRemainingPackingTarget;

/**
 * Cancel order and refund the paid amount as credit balance.
 */
/**
 * Cancel order and refund the paid amount as credit balance.
 */
exports.cancelOrderDao = async ({ orderId, processOrderId, userId }) => {
    if ((!orderId && !processOrderId) || !userId) {
        throw new Error("orderId or processOrderId and userId are required");
    }

    const pool = db.collectionofficer;

    // Promise helpers
    const poolQuery = (sql, params) =>
        new Promise((res, rej) =>
            pool.query(sql, params, (e, r) => (e ? rej(e) : res(r))),
        );
    const getConnection = () =>
        new Promise((res, rej) =>
            pool.getConnection((e, c) => (e ? rej(e) : res(c))),
        );
    const run = (conn, sql, params) =>
        new Promise((res, rej) =>
            conn.query(sql, params, (e, r) => (e ? rej(e) : res(r))),
        );
    const begin = (conn) =>
        new Promise((res, rej) =>
            conn.beginTransaction((e) => (e ? rej(e) : res())),
        );
    const commit = (conn) =>
        new Promise((res, rej) => conn.commit((e) => (e ? rej(e) : res())));
    const rollback = (conn) => new Promise((res) => conn.rollback(() => res()));

    // 0. Find the process order + verify ownership (read-only)
    const findSql = `
        SELECT
            po.id AS processOrderId,
            po.orderId AS actualOrderId,
            po.invNo
        FROM processorders po
        INNER JOIN orders o ON po.orderId = o.id
        WHERE (po.id = ? OR o.id = ?) AND o.userId = ?
        ORDER BY po.id DESC
        LIMIT 1
    `;
    const searchId = processOrderId || orderId;
    const found = await poolQuery(findSql, [searchId, searchId, userId]);

    if (!found || found.length === 0) {
        throw new Error(
            "Order not found or you do not have permission to cancel this order",
        );
    }

    const pOrderId = found[0].processOrderId;
    const actualOrderId = found[0].actualOrderId;
    const invNo = found[0].invNo;

    const connection = await getConnection();

    try {
        await begin(connection);

        // 1. Lock the row and read the CURRENT values + order type
        const lockedRows = await run(
            connection,
            `SELECT po.amount, po.creditPaid, po.moneyPaid, po.paymentMethod, po.isPaid, po.status,
                    po.fullTotal, o.ordType
             FROM processorders po
             INNER JOIN orders o ON po.orderId = o.id
             WHERE po.id = ?
             FOR UPDATE`,
            [pOrderId],
        );

        if (!lockedRows || lockedRows.length === 0) {
            throw new Error("Order not found");
        }

        const order = lockedRows[0];

        const currentStatus = order.status ? order.status.trim().toLowerCase() : "";
        if (currentStatus === "cancelled") {
            throw new Error("Order is already cancelled");
        }
        if (currentStatus === "delivered" || currentStatus === "picked up") {
            throw new Error("Completed order cannot be cancelled");
        }

        const isSubscriptionOrder = isSubscriptionOrdType(order.ordType);
        let subAllocatedPackPrice = 0;
        if (isSubscriptionOrder) {
            // Read-only lock to confirm subscription upfront allocation without mutating usedallocated/remainOrdCount
            const subRows = await run(
                connection,
                `SELECT packPrice, allPackPrice, allocatedAmount, usedallocated
                 FROM ordersubcriptions
                 WHERE orderId = ?
                 LIMIT 1
                 FOR UPDATE`,
                [actualOrderId],
            );
            const subRow = subRows && subRows[0];
            if (
                subRow &&
                (subRow.allocatedAmount != null || subRow.usedallocated != null)
            ) {
                subAllocatedPackPrice = Math.max(
                    0,
                    parseFloat(subRow.allPackPrice ?? subRow.packPrice) || 0,
                );
            }
        }

        // 2. FIX: refund = creditPaid + moneyPaid (taken from the locked row,
        // before the columns are reset below).
        // moneyPaid counts only when the order is really paid (isPaid = 1), so an
        // unpaid card / cash order never refunds money the customer did not pay.
        // For Subscription orders, never refund the package subscription amount that
        // is already accounted for in ordersubcriptions allocation; only refund any
        // separately paid additional items above packPrice.
        const rawCreditPaid = parseFloat(order.creditPaid) || 0;
        const rawMoneyPaid = parseFloat(order.moneyPaid) || 0;
        const isOrderPaid =
            Number(order.isPaid) === 1 || order.isPaid === true;

        const totalPaidOnProcessOrder = round2(
            rawCreditPaid + (isOrderPaid ? rawMoneyPaid : 0),
        );
        const refundCreditAmount = isSubscriptionOrder
            ? round2(Math.max(0, totalPaidOnProcessOrder - subAllocatedPackPrice))
            : totalPaidOnProcessOrder;

        // 3. Mark as Cancelled AND reset the payment columns
        const cancelResult = await run(
            connection,
            `UPDATE processorders
             SET status = 'Cancelled',
                 isPaid = 0,
                 amount = 0,
                 creditPaid = 0,
                 moneyPaid = 0
             WHERE id = ?
               AND LOWER(TRIM(status)) <> 'cancelled'`,
            [pOrderId],
        );

        if (cancelResult.affectedRows === 0) {
            throw new Error("Order is already cancelled");
        }

        // 4. Refund to marketplaceusers.creditBalance
        let newCreditBalance = null;
        if (refundCreditAmount > 0) {
            await run(
                connection,
                "UPDATE marketplaceusers SET creditBalance = creditBalance + ? WHERE id = ?",
                [refundCreditAmount, userId],
            );

            const creditRows = await run(
                connection,
                "SELECT creditBalance FROM marketplaceusers WHERE id = ?",
                [userId],
            );
            if (creditRows && creditRows.length > 0) {
                newCreditBalance = parseFloat(creditRows[0].creditBalance || 0);
            }
        }

        // 5. Notifications (failures are logged but don't block the cancel)
        const invNoDisplay = invNo || `ORD-${actualOrderId}`;
        const notifMsg = `Your order #${invNoDisplay} has been cancelled successfully.`;

        try {
            const notifInsertRes = await run(
                connection,
                `INSERT INTO ordernotfication (orderId, Title, message, isRead, createdAt)
                 VALUES (?, 'Order Cancelled', ?, 0, NOW())`,
                [pOrderId, notifMsg],
            );
            if (notifInsertRes?.insertId) {
                markNotificationDispatched(notifInsertRes.insertId);
                recordDispatchedNotificationDao(notifInsertRes.insertId).catch(() => { });
            }
        } catch (notifErr) {
            console.error("❌ Error inserting ordernotfication on cancel:", notifErr);
        }

        try {
            const updateDashResult = await run(
                connection,
                `UPDATE dashnotification
                 SET title = 'Order is Cancelled', readStatus = 0, createdAt = NOW()
                 WHERE orderId = ?`,
                [pOrderId],
            );

            if (!updateDashResult || updateDashResult.affectedRows === 0) {
                await run(
                    connection,
                    `INSERT INTO dashnotification (orderId, title, readStatus, createdAt)
                     VALUES (?, 'Order is Cancelled', 0, NOW())`,
                    [pOrderId],
                );
            }
        } catch (dashErr) {
            console.error("❌ Error updating dashnotification on cancel:", dashErr);
        }

        await commit(connection);

        // Sales Dash real-time notification
        try {
            const salesdashNotificationService = require("../services/salesdash-notification-service");
            if (
                typeof salesdashNotificationService?.notifySalesDashOrderCancelled ===
                "function"
            ) {
                salesdashNotificationService
                    .notifySalesDashOrderCancelled(pOrderId, invNoDisplay)
                    .catch((err) => {
                        console.warn(
                            "⚠️ [CancelOrder] SalesDash notification error:",
                            err?.message,
                        );
                    });
            }
        } catch (sdErr) {
            console.warn(
                "⚠️ [CancelOrder] SalesDash notification setup error:",
                sdErr?.message,
            );
        }

        // Polygon customer app push notification (Expo/FCM) & Socket.IO
        try {
            const polygonNotificationService = require("../services/polygon-notification-service");
            if (
                typeof polygonNotificationService?.notifyPolygonOrderCancelled ===
                "function"
            ) {
                await polygonNotificationService
                    .notifyPolygonOrderCancelled(pOrderId, invNoDisplay, userId);
            }
        } catch (polyErr) {
            console.warn(
                "⚠️ [CancelOrder] Polygon customer notification setup error:",
                polyErr?.message,
            );
        }

        return {
            success: true,
            orderId: actualOrderId,
            processOrderId: pOrderId,
            invoiceNo: invNo,
            status: "Cancelled",
            refundCreditAmount,
            newCreditBalance,
            message:
                refundCreditAmount > 0
                    ? `Order cancelled. Rs. ${refundCreditAmount.toFixed(2)} added to your credit balance.`
                    : "Order cancelled successfully.",
        };
    } catch (err) {
        await rollback(connection);
        throw err;
    } finally {
        connection.release();
    }
};

// processorders.discount = ONLY the ala carte discount (orderadditionalitems.discount).
// Package price differences are NOT added to the discount.
// Set to true only if package discount should also be added.
const INCLUDE_PACKAGE_DISCOUNT = false;

/**
 * Confirm an order with live marketplace prices (Retail + Wholesale).
 *  - Re-prices orderadditionalitems from live marketplaceitems
 *  - Updates processorders (total, fullTotal, discount, amount, moneyPaid, isConfirmed)
 *  - Generates QR code if missing
 *  - Creates the NEXT processorders row (+ orderpackage + orderadditionalitems)
 *    for recurring / subscription orders, once, on the 0 -> 1 confirm transition
 */
exports.confirmOrderWithLivePricesDao = async ({
    orderId,
    processOrderId,
    sheduleDate = null,
    userId,
    newTotal = null,
    isPaid = null,
    deliveryCharge: reqDeliveryCharge = null,
}) => {
    // lazy require avoids any circular-dependency problem between the two DAOs
    const orderDao = require("./order.dao");
    const db = require("../startup/database");

    const round2 = (n) => Number((Number(n) || 0).toFixed(2));

    const q = (conn, sql, params = []) =>
        new Promise((resolve, reject) => {
            conn.query(sql, params, (err, results) => {
                if (err) return reject(err);
                resolve(results || []);
            });
        });

    const searchId = processOrderId || orderId;
    if (!searchId) throw new Error("orderId or processOrderId is required");

    const connection = await new Promise((resolve, reject) => {
        db.collectionofficer.getConnection((err, conn) =>
            err ? reject(err) : resolve(conn),
        );
    });
    await new Promise((resolve, reject) =>
        connection.beginTransaction((err) => (err ? reject(err) : resolve())),
    );

    try {
        // 1. Lock the process order (ownership enforced via o.userId)
        let poRows;
        if (!processOrderId && orderId && sheduleDate) {
            const targetYmd = String(sheduleDate).trim().slice(0, 10);
            poRows = await q(
                connection,
                `SELECT po.id AS processOrderId,
                        po.orderId AS actualOrderId,
                        po.orderId,
                        po.invNo, po.qrCode, po.sheduleDate,
                        po.paymentMethod, po.isPaid, po.isConfirmed, po.status,
                        po.creditPaid, po.moneyPaid, po.amount,
                        po.total AS oldTotal, po.fullTotal AS oldFullTotal, po.discount AS oldDiscount,
                        po.deliveryCharge, po.curDlvrCharge,
                        po.isCoupon, po.couponType, po.couponValue,
                        o.ordType, o.isPackage, o.isFinalizeImdt, o.userId, o.delivaryMethod
                 FROM processorders po
                 INNER JOIN orders o ON o.id = po.orderId
                 WHERE po.orderId = ?
                   AND DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') = ?
                   AND LOWER(TRIM(COALESCE(po.status, ''))) <> 'cancelled'
                   AND (o.userId = ? OR ? IS NULL)
                 ORDER BY po.id DESC
                 LIMIT 1
                 FOR UPDATE`,
                [orderId, targetYmd, userId || null, userId || null],
            );

            // Recurring/subscription preview where no processorders row exists yet for target date:
            // create it now as confirmed (isConfirmed = 1 + QR + single subscription decrement).
            if (!poRows || poRows.length === 0) {
                const ordRows = await q(
                    connection,
                    `SELECT id, userId, ordType, isPackage, delivaryMethod
                     FROM orders
                     WHERE id = ? AND (userId = ? OR ? IS NULL)
                     LIMIT 1
                     FOR UPDATE`,
                    [orderId, userId || null, userId || null],
                );
                if (!ordRows || ordRows.length === 0) {
                    throw new Error("Order not found or unauthorized");
                }
                const ordMeta = ordRows[0];
                const isSubOrd = orderDao.isSubscriptionOrdType(ordMeta.ordType);

                const tplRows = await q(
                    connection,
                    `SELECT MIN(id) AS templateId
                     FROM processorders
                     WHERE orderId = ?`,
                    [orderId],
                );
                const templateId = tplRows?.[0]?.templateId || null;

                if (isSubOrd) {
                    await q(
                        connection,
                        `SELECT id FROM ordersubcriptions WHERE orderId = ? LIMIT 1 FOR UPDATE`,
                        [orderId],
                    );
                }

                const isPickupOrd =
                    String(ordMeta.delivaryMethod || "").trim().toUpperCase() === "PICKUP";
                let shouldWaiveDelivery =
                    reqDeliveryCharge !== null &&
                    reqDeliveryCharge !== undefined &&
                    Number(reqDeliveryCharge) === 0;
                if (!isSubOrd && !isPickupOrd && !shouldWaiveDelivery) {
                    const subMatch = await orderDao.checkConfirmedSubscriptionOnDateDao(
                        ordMeta.userId,
                        targetYmd,
                        connection,
                    );
                    shouldWaiveDelivery = Boolean(subMatch?.hasConfirmedSubscription);
                }

                const created = await orderDao.createProcessOrderWithTransactionDao(
                    connection,
                    {
                        orderId: Number(orderId),
                        sourceProcessOrderId: templateId,
                        resolveFromOrder: true,
                        progressSubscription: true,
                        status: "Ordered",
                        sheduleDate: targetYmd,
                        isConfirmed: 1,
                        skipQrCode: false,
                        isCoupon: 0,
                        couponId: null,
                        couponType: null,
                        couponValue: 0,
                        ...(isSubOrd
                            ? {
                                paymentMethod: "Card",
                                isPaid: 1,
                                deliveryCharge: 0,
                            }
                            : {
                                ...(shouldWaiveDelivery ? { deliveryCharge: 0 } : {}),
                                ...(isPaid !== null && isPaid !== undefined
                                    ? { isPaid: Number(isPaid) }
                                    : {}),
                                ...(newTotal !== null && newTotal !== undefined
                                    ? {
                                        amount: Number(isPaid) === 1 ? round2(newTotal) : 0,
                                        moneyPaid: Number(isPaid) === 1 ? round2(newTotal) : 0,
                                    }
                                    : {}),
                            }),
                    },
                );

                await orderDao.ensureProcessOrderQrCodeWithTransaction(connection, {
                    processOrderId: created.insertId,
                    invNo: created.invNo,
                    qrCode: created.qrCodeUrl,
                });

                await new Promise((resolve, reject) =>
                    connection.commit((err) => (err ? reject(err) : resolve())),
                );
                connection.release();

                return {
                    status: true,
                    message: "Order confirmed successfully",
                    invNo: created.invNo,
                    processOrderId: created.insertId,
                    orderId: Number(orderId),
                    createdNewProcessOrder: true,
                    nextOrder: null,
                };
            }
        } else {
            poRows = await q(
                connection,
                `SELECT po.id AS processOrderId,
                        po.orderId AS actualOrderId,
                        po.orderId,
                        po.invNo, po.qrCode, po.sheduleDate,
                        po.paymentMethod, po.isPaid, po.isConfirmed, po.status,
                        po.creditPaid, po.moneyPaid, po.amount,
                        po.total AS oldTotal, po.fullTotal AS oldFullTotal, po.discount AS oldDiscount,
                        po.deliveryCharge, po.curDlvrCharge,
                        po.isCoupon, po.couponType, po.couponValue,
                        o.ordType, o.isPackage, o.isFinalizeImdt, o.userId, o.delivaryMethod
                 FROM processorders po
                 INNER JOIN orders o ON o.id = po.orderId
                 WHERE ${processOrderId ? "po.id = ?" : "po.orderId = ?"}
                   AND (o.userId = ? OR ? IS NULL)
                 ORDER BY (COALESCE(po.isConfirmed, 0) = 0) DESC, po.sheduleDate ASC, po.id ASC
                 LIMIT 1
                 FOR UPDATE`,
                [searchId, userId || null, userId || null],
            );
        }

        if (!poRows || poRows.length === 0) {
            throw new Error("Order not found or unauthorized");
        }
        const po = poRows[0];
        const poId = po.processOrderId;

        if (String(po.status || "").trim().toLowerCase() === "cancelled") {
            throw new Error("Cancelled orders cannot be confirmed");
        }

        const wasConfirmed = Number(po.isConfirmed) === 1;
        const isSubscriptionOrder = orderDao.isSubscriptionOrdType(po.ordType);
        const reqIsPaid = isPaid !== null && isPaid !== undefined ? Number(isPaid) === 1 : false;

        // Subscription orders already confirmed never re-run
        if (wasConfirmed && (isSubscriptionOrder || !reqIsPaid)) {
            await new Promise((resolve) => connection.rollback(() => resolve()));
            connection.release();
            return {
                message: "Order is already confirmed",
                alreadyConfirmed: true,
                invNo: po.invNo,
                processOrderId: poId,
                orderId: po.actualOrderId,
                nextOrder: null,
            };
        }

        // 2. Re-price additional items with live marketplace prices
        const items = await q(
            connection,
            `SELECT oai.id, oai.productId, oai.qty, oai.unit,
                    mi.normalPrice, mi.discountedPrice, mi.discount, mi.unitType
             FROM orderadditionalitems oai
             INNER JOIN marketplaceitems mi ON mi.id = oai.productId
             WHERE oai.proOrderId = ?
             ORDER BY oai.id ASC`,
            [poId],
        );

        let normalItemsTotal = 0;
        let discountedItemsTotal = 0;
        for (const item of items) {
            const line = orderDao.calculateAdditionalItemPricing(
                item.qty,
                item.unit,
                item,
            );
            await q(
                connection,
                `UPDATE orderadditionalitems
                 SET normalPrice = ?, price = ?, discount = ?
                 WHERE id = ?`,
                [line.normalPrice, line.price, line.discount, item.id],
            );
            normalItemsTotal = round2(normalItemsTotal + line.normalPrice);
            discountedItemsTotal = round2(discountedItemsTotal + line.price);
        }

        // 3. Package total (Regular orders use packageFee; subscriptions keep stored totals)
        let packageTotal = 0;
        if (!isSubscriptionOrder && Number(po.isPackage) === 1) {
            const pkgRows = await q(
                connection,
                `SELECT op.qty, COALESCE(mp.packageFee, 0) AS packageFee
                 FROM orderpackage op
                 INNER JOIN marketplacepackages mp ON mp.id = op.packageId
                 WHERE op.orderId = ?`,
                [poId],
            );
            for (const p of pkgRows) {
                packageTotal = round2(
                    packageTotal +
                    (parseFloat(p.packageFee) || 0) * (parseInt(p.qty, 10) || 1),
                );
            }
        }

        // 4. Compute totals
        const couponTypeLower = String(po.couponType || "").toLowerCase();
        const isFreeDeliveryCoupon =
            Number(po.isCoupon) === 1 &&
            couponTypeLower.includes("free") &&
            couponTypeLower.includes("deliv");

        let hasSameDaySubscriptionFreeDelivery = false;
        const isDeliveryMethod =
            String(po.delivaryMethod || "").trim().toUpperCase() === "DELIVERY";
        if (!isSubscriptionOrder && isDeliveryMethod && po.sheduleDate && po.userId) {
            const subMatch = await orderDao.checkConfirmedSubscriptionOnDateDao(
                po.userId,
                po.sheduleDate,
                connection,
            );
            hasSameDaySubscriptionFreeDelivery = Boolean(
                subMatch?.hasConfirmedSubscription,
            );
        }

        const rawDeliveryCharge =
            po.curDlvrCharge != null && po.curDlvrCharge !== ""
                ? po.curDlvrCharge
                : po.deliveryCharge;
        const waiveDeliveryForSameDaySub = hasSameDaySubscriptionFreeDelivery;
        const deliveryCharge =
            isFreeDeliveryCoupon || waiveDeliveryForSameDaySub
                ? 0
                : round2(parseFloat(rawDeliveryCharge) || 0);
        const couponValue =
            Number(po.isCoupon) === 1 && !isFreeDeliveryCoupon
                ? round2(parseFloat(po.couponValue) || 0)
                : 0;

        let newFullTotal;
        let newDiscount;
        let newOrderTotal;

        if (isSubscriptionOrder) {
            // subscription rows are priced from ordersubcriptions.packPrice, never re-priced here
            const curRows = await q(
                connection,
                `SELECT total, fullTotal, discount FROM processorders WHERE id = ?`,
                [poId],
            );
            const cur = curRows[0] || {};
            newFullTotal = round2(cur.fullTotal);
            newDiscount = round2(cur.discount);
            newOrderTotal = round2(cur.total);
        } else {
            const discountedGrand = round2(
                packageTotal + discountedItemsTotal + deliveryCharge,
            );
            newFullTotal = Math.max(0, round2(discountedGrand - couponValue));
            newDiscount = Math.max(
                0,
                round2(normalItemsTotal - discountedItemsTotal),
            );
            newOrderTotal = round2(newFullTotal + newDiscount);
        }

        const oldFullTotal = round2(
            parseFloat(po.oldFullTotal ?? po.fullTotal ?? po.amount) || 0,
        );
        const oldCreditPaid = round2(parseFloat(po.creditPaid) || 0);
        const oldMoneyPaid = round2(parseFloat(po.moneyPaid) || 0);
        const oldAmount = round2(parseFloat(po.amount) || 0);
        const wasOrderPaid = Number(po.isPaid) === 1;

        // If gateway webhook (markOrderPaidDao) already marked isConfirmed = 1 before
        // confirmOrderWithLivePrices arrived with isPaid = 1: skip if already synced,
        // otherwise sync the updated total/fullTotal/discount/amount/creditPaid/moneyPaid once.
        if (wasConfirmed) {
            const alreadySynced =
                Math.abs(oldFullTotal - newFullTotal) < 0.01 &&
                Math.abs(oldAmount - newFullTotal) < 0.01;
            if (alreadySynced) {
                await new Promise((resolve) => connection.rollback(() => resolve()));
                connection.release();
                return {
                    message: "Order is already confirmed",
                    alreadyConfirmed: true,
                    invNo: po.invNo,
                    processOrderId: poId,
                    orderId: po.actualOrderId,
                    nextOrder: null,
                };
            }

            const syncedCreditPaid = round2(Math.min(oldCreditPaid, newFullTotal));
            const syncedMoneyPaid = round2(Math.max(0, newFullTotal - syncedCreditPaid));
            const syncDeliveryResetSql = waiveDeliveryForSameDaySub
                ? ", deliveryCharge = 0, curDlvrCharge = 0"
                : "";
            await q(
                connection,
                `UPDATE processorders
                 SET total = ?, fullTotal = ?, discount = ?,
                     isPaid = 1, amount = ?, creditPaid = ?, moneyPaid = ?
                     ${syncDeliveryResetSql}
                     ${syncedMoneyPaid > 0 ? ", paymentMethod = 'Card'" : ""}
                 WHERE id = ?`,
                [
                    newOrderTotal,
                    newFullTotal,
                    newDiscount,
                    newFullTotal,
                    syncedCreditPaid,
                    syncedMoneyPaid,
                    poId,
                ],
            );
            await orderDao.ensureProcessOrderQrCodeWithTransaction(connection, po);
            await new Promise((resolve, reject) =>
                connection.commit((err) => (err ? reject(err) : resolve())),
            );
            connection.release();

            return {
                status: true,
                message: "Order confirmed successfully",
                invNo: po.invNo,
                processOrderId: poId,
                orderId: po.actualOrderId,
                total: newOrderTotal,
                fullTotal: newFullTotal,
                discount: newDiscount,
                creditPaid: syncedCreditPaid,
                moneyPaid: syncedMoneyPaid,
                nextOrder: null,
            };
        }

        // 5. Payment fields + wallet refund/creditPaid adjustment
        const paidFlag =
            isPaid !== null && isPaid !== undefined
                ? Number(isPaid)
                : Number(po.isPaid);
        const alreadyPaid = wasOrderPaid
            ? oldAmount > 0
                ? oldAmount
                : round2(oldCreditPaid + oldMoneyPaid)
            : oldCreditPaid;

        let paymentSql = "";
        const paymentParams = [];
        let newCreditPaid = oldCreditPaid;
        let creditRefund = 0;

        if (!isSubscriptionOrder) {
            if (paidFlag === 1) {
                if (alreadyPaid > newFullTotal + 0.005) {
                    // Order total decreased below paid amount -> refund diff to wallet & cap creditPaid
                    creditRefund = round2(alreadyPaid - newFullTotal);
                    newCreditPaid = round2(Math.min(oldCreditPaid, newFullTotal));
                }
                const paidAmount = newFullTotal;
                const paidMoney = Math.max(0, round2(paidAmount - newCreditPaid));
                paymentSql = `, isPaid = 1, amount = ?, creditPaid = ?, moneyPaid = ?`;
                paymentParams.push(paidAmount, newCreditPaid, paidMoney);
                if (paidMoney > 0) {
                    paymentSql += `, paymentMethod = 'Card'`;
                }
            } else {
                // Cash (isPaid = 0), possibly with partial wallet creditPaid
                if (oldCreditPaid > newFullTotal + 0.005) {
                    creditRefund = round2(oldCreditPaid - newFullTotal);
                    newCreditPaid = newFullTotal;
                    paymentSql = `, creditPaid = ?`;
                    paymentParams.push(newCreditPaid);
                }
            }

            if (creditRefund > 0 && po.userId) {
                await applyCreditChange(
                    (sql, params) => q(connection, sql, params),
                    po.userId,
                    creditRefund,
                );
            }
        } else if (paidFlag === 1) {
            const paidAmount =
                newTotal !== null &&
                    newTotal !== undefined &&
                    !isNaN(parseFloat(newTotal))
                    ? round2(parseFloat(newTotal))
                    : newFullTotal;
            const paidMoney = Math.max(0, round2(paidAmount - oldCreditPaid));
            paymentSql = `, isPaid = 1, amount = ?, moneyPaid = ?`;
            paymentParams.push(paidAmount, paidMoney);
            if (paidMoney > 0) {
                paymentSql += `, paymentMethod = 'Card'`;
            }
        }

        // 6. Update processorders + confirm
        const deliveryResetSql = waiveDeliveryForSameDaySub
            ? `, deliveryCharge = 0, curDlvrCharge = 0`
            : "";
        await q(
            connection,
            `UPDATE processorders
             SET total = ?, fullTotal = ?, discount = ?, isConfirmed = 1
                 ${deliveryResetSql}
                 ${paymentSql}
             WHERE id = ?`,
            [newOrderTotal, newFullTotal, newDiscount, ...paymentParams, poId],
        );

        // 7. QR code for the confirmed order
        await orderDao.ensureProcessOrderQrCodeWithTransaction(connection, po);

        // 8. Update subscription allocation if this existing Subscription order (Order #1)
        //    has not yet deducted its packPrice from usedallocated; never create next order here.
        if (isSubscriptionOrder) {
            await q(
                connection,
                `UPDATE ordersubcriptions
                 SET usedallocated = GREATEST(
                     0,
                     usedallocated - COALESCE(allPackPrice, packPrice, 0)
                 )
                 WHERE orderId = ?
                   AND usedallocated IS NOT NULL
                   AND allocatedAmount IS NOT NULL
                   AND usedallocated = allocatedAmount`,
                [po.actualOrderId],
            );
        }

        // Reduce remainOrdCount when an unconfirmed Regular Recurring delivery transitions 0 -> 1
        if (!wasConfirmed && !isSubscriptionOrder) {
            await q(
                connection,
                `UPDATE ordersubcriptions
                 SET remainOrdCount = GREATEST(0, COALESCE(remainOrdCount, 0) - 1)
                 WHERE orderId = ?`,
                [po.actualOrderId],
            );
        }

        await new Promise((resolve, reject) =>
            connection.commit((err) => (err ? reject(err) : resolve())),
        );
        connection.release();

        return {
            status: true,
            message: "Order confirmed successfully",
            invNo: po.invNo,
            processOrderId: poId,
            orderId: po.actualOrderId,
            total: newOrderTotal,
            fullTotal: newFullTotal,
            discount: newDiscount,
            nextOrder: null,
        };
    } catch (err) {
        await new Promise((resolve) => connection.rollback(() => resolve()));
        connection.release();
        throw err;
    }
};

exports.cancelOrderBeforeConfirmDao = async ({
    orderId,
    processOrderId,
    sheduleDate = null,
    userId,
}) => {
    if ((!orderId && !processOrderId) || !userId) {
        throw new Error("orderId or processOrderId and userId are required");
    }

    const orderDao = require("./order.dao");
    const pool = db.collectionofficer;

    // Promise helpers
    const poolQuery = (sql, params) =>
        new Promise((res, rej) =>
            pool.query(sql, params, (e, r) => (e ? rej(e) : res(r))),
        );
    const getConnection = () =>
        new Promise((res, rej) =>
            pool.getConnection((e, c) => (e ? rej(e) : res(c))),
        );
    const run = (conn, sql, params) =>
        new Promise((res, rej) =>
            conn.query(sql, params, (e, r) => (e ? rej(e) : res(r))),
        );
    const begin = (conn) =>
        new Promise((res, rej) =>
            conn.beginTransaction((e) => (e ? rej(e) : res())),
        );
    const commit = (conn) =>
        new Promise((res, rej) => conn.commit((e) => (e ? rej(e) : res())));
    const rollback = (conn) => new Promise((res) => conn.rollback(() => res()));

    const targetYmd =
        !processOrderId && orderId && sheduleDate
            ? String(sheduleDate).trim().slice(0, 10)
            : null;

    // 0. Find the matching processorders row
    let found = [];
    if (targetYmd) {
        found = await poolQuery(
            `SELECT
                po.id AS processOrderId,
                po.orderId AS actualOrderId,
                po.invNo
             FROM processorders po
             INNER JOIN orders o ON po.orderId = o.id
             WHERE po.orderId = ?
               AND DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') = ?
               AND o.userId = ?
             ORDER BY po.id DESC
             LIMIT 1`,
            [orderId, targetYmd, userId],
        );

        // No row yet for this delivery date: create it as Cancelled
        // and reduce remainOrdCount only
        if (!found || found.length === 0) {
            const connection = await getConnection();
            try {
                await begin(connection);

                // Lock the parent order so two cancel requests
                // cannot both create a row for the same date
                const ordRows = await run(
                    connection,
                    `SELECT id, userId, ordType, isPackage
                     FROM orders
                     WHERE id = ? AND userId = ?
                     LIMIT 1
                     FOR UPDATE`,
                    [orderId, userId],
                );
                if (!ordRows || ordRows.length === 0) {
                    throw new Error(
                        "Order not found or you do not have permission to cancel this order",
                    );
                }

                const existing = await run(
                    connection,
                    `SELECT id AS processOrderId, orderId AS actualOrderId, invNo, status
                     FROM processorders
                     WHERE orderId = ?
                       AND DATE_FORMAT(sheduleDate, '%Y-%m-%d') = ?
                     ORDER BY id DESC
                     LIMIT 1
                     FOR UPDATE`,
                    [orderId, targetYmd],
                );

                if (existing && existing.length > 0) {
                    const existingStatus = String(existing[0].status || "")
                        .trim()
                        .toLowerCase();
                    if (existingStatus === "cancelled") {
                        throw new Error("Order is already cancelled");
                    }
                    // Row was created in the meantime: cancel it in the normal flow below
                    found = existing;
                    await rollback(connection);
                } else {
                    // The date must be one of the scheduled delivery dates
                    const scheduleRows = await run(
                        connection,
                        `SELECT allSheduleDates
                         FROM ordersubcriptions
                         WHERE orderId = ?
                         LIMIT 1
                         FOR UPDATE`,
                        [orderId],
                    );
                    const rawDates = scheduleRows?.[0]?.allSheduleDates;
                    const datesText =
                        typeof rawDates === "string"
                            ? rawDates
                            : JSON.stringify(rawDates || []);

                    if (!datesText.includes(`"${targetYmd}"`)) {
                        throw new Error(
                            "This date is not a scheduled delivery for this order",
                        );
                    }

                    const tplRows = await run(
                        connection,
                        `SELECT MIN(id) AS templateId
                         FROM processorders
                         WHERE orderId = ?`,
                        [orderId],
                    );
                    const templateId = tplRows?.[0]?.templateId || null;

                    const isSubOrder = isSubscriptionOrdType(ordRows[0].ordType);

                    const created = await orderDao.createProcessOrderWithTransactionDao(
                        connection,
                        {
                            orderId: Number(orderId),
                            sourceProcessOrderId: templateId,
                            resolveFromOrder: true,
                            // false: usedallocated must not change on cancel
                            progressSubscription: false,
                            status: "Cancelled",
                            sheduleDate: targetYmd,
                            isConfirmed: 0,
                            skipQrCode: true,
                            isCoupon: 0,
                            couponId: null,
                            couponType: null,
                            couponValue: 0,
                            // Subscription: the DAO fills isPaid = 1 and
                            // amount / creditPaid / moneyPaid from packPrice.
                            // Recurring: nothing was paid, so keep zero.
                            ...(isSubOrder
                                ? {}
                                : { isPaid: 0, amount: 0, creditPaid: 0, moneyPaid: 0 }),
                        },
                    );

                    // Reduce remaining count only (subscription and recurring)
                    await run(
                        connection,
                        `UPDATE ordersubcriptions
                         SET remainOrdCount = GREATEST(0, COALESCE(remainOrdCount, 0) - 1)
                         WHERE orderId = ?`,
                        [orderId],
                    );

                    // Record cancelled paid subscription delivery in returncanceltransaction
                    if (isSubOrder && created?.insertId) {
                        const createdRows = await run(
                            connection,
                            `SELECT isPaid, amount FROM processorders WHERE id = ? LIMIT 1`,
                            [created.insertId],
                        );
                        const createdOrder = createdRows && createdRows[0];
                        if (createdOrder && Number(createdOrder.isPaid) === 1) {
                            await run(
                                connection,
                                `INSERT INTO returncanceltransaction (orderId, amount, note, createdAt)
                                 VALUES (?, ?, ?, NOW())`,
                                [
                                    created.insertId,
                                    round2(parseFloat(createdOrder.amount) || 0),
                                    "The customer voluntarily cancelled the order.",
                                ],
                            );
                        }
                    }

                    await commit(connection);

                    return {
                        success: true,
                        message: "Order cancelled successfully",
                        processOrderId: created.insertId,
                        orderId: Number(orderId),
                        invNo: created.invNo,
                        status: "Cancelled",
                        refundCreditAmount: 0,
                        newCreditBalance: null,
                    };
                }
            } catch (err) {
                await rollback(connection);
                throw err;
            } finally {
                connection.release();
            }
        }
    } else {
        const findSql = processOrderId
            ? `SELECT
                po.id AS processOrderId,
                po.orderId AS actualOrderId,
                po.invNo
               FROM processorders po
               INNER JOIN orders o ON po.orderId = o.id
               WHERE po.id = ? AND o.userId = ?
               LIMIT 1`
            : `SELECT
                po.id AS processOrderId,
                po.orderId AS actualOrderId,
                po.invNo
               FROM processorders po
               INNER JOIN orders o ON po.orderId = o.id
               WHERE (po.id = ? OR o.id = ?) AND o.userId = ?
               ORDER BY po.id DESC
               LIMIT 1`;
        const searchId = processOrderId || orderId;
        const findParams = processOrderId
            ? [processOrderId, userId]
            : [searchId, searchId, userId];
        found = await poolQuery(findSql, findParams);
    }

    if (!found || found.length === 0) {
        throw new Error(
            "Order not found or you do not have permission to cancel this order",
        );
    }

    // Existing row: it was already counted in remainOrdCount when it was
    // created, so the count is not reduced again here
    const pOrderId = found[0].processOrderId;
    const actualOrderId = found[0].actualOrderId;
    const invNo = found[0].invNo;

    const connection = await getConnection();

    try {
        await begin(connection);

        // 1. Lock the row and read the CURRENT values + order type
        const lockedRows = await run(
            connection,
            `SELECT po.amount, po.creditPaid, po.moneyPaid, po.paymentMethod, po.isPaid,
                    po.status, po.isConfirmed, po.fullTotal, o.ordType
             FROM processorders po
             INNER JOIN orders o ON po.orderId = o.id
             WHERE po.id = ?
             FOR UPDATE`,
            [pOrderId],
        );

        if (!lockedRows || lockedRows.length === 0) {
            throw new Error("Order not found");
        }

        const order = lockedRows[0];

        const currentStatus = order.status ? order.status.trim().toLowerCase() : "";
        if (currentStatus === "cancelled") {
            throw new Error("Order is already cancelled");
        }
        if (currentStatus === "delivered" || currentStatus === "picked up") {
            throw new Error("Completed order cannot be cancelled");
        }
        if (Number(order.isConfirmed) === 1) {
            throw new Error(
                "This order has already been confirmed. Please use the regular cancel option.",
            );
        }

        const isSubscriptionOrder = isSubscriptionOrdType(order.ordType);
        let subAllocatedPackPrice = 0;
        if (isSubscriptionOrder) {
            const subRows = await run(
                connection,
                `SELECT packPrice, allPackPrice, allocatedAmount, usedallocated
                 FROM ordersubcriptions
                 WHERE orderId = ?
                 LIMIT 1
                 FOR UPDATE`,
                [actualOrderId],
            );
            const subRow = subRows && subRows[0];
            if (
                subRow &&
                (subRow.allocatedAmount != null || subRow.usedallocated != null)
            ) {
                subAllocatedPackPrice = Math.max(
                    0,
                    parseFloat(subRow.allPackPrice ?? subRow.packPrice) || 0,
                );
            }
        }

        // 2. Refundable credit: for subscriptions, only the excess above packPrice
        const rawCreditPaid = parseFloat(order.creditPaid) || 0;
        const refundCreditAmount = isSubscriptionOrder
            ? round2(Math.max(0, rawCreditPaid - subAllocatedPackPrice))
            : rawCreditPaid;

        // 3. Mark as Cancelled. Payment columns keep their existing values.
        const cancelResult = await run(
            connection,
            `UPDATE processorders
             SET status = 'Cancelled'
             WHERE id = ?
               AND LOWER(TRIM(status)) <> 'cancelled'`,
            [pOrderId],
        );

        if (cancelResult.affectedRows === 0) {
            throw new Error("Order is already cancelled");
        }

        // Reduce remainOrdCount for unconfirmed Regular Recurring orders
        if (!isSubscriptionOrder) {
            await run(
                connection,
                `UPDATE ordersubcriptions
                 SET remainOrdCount = GREATEST(0, COALESCE(remainOrdCount, 0) - 1)
                 WHERE orderId = ?`,
                [actualOrderId],
            );
        }

        // 4. Refund the credit part to marketplaceusers.creditBalance
        let newCreditBalance = null;
        if (refundCreditAmount > 0) {
            const creditUpdate = await run(
                connection,
                "UPDATE marketplaceusers SET creditBalance = creditBalance + ? WHERE id = ?",
                [refundCreditAmount, userId],
            );

            // If no user row was updated the credit would be lost: roll back
            if (!creditUpdate || creditUpdate.affectedRows !== 1) {
                throw new Error(
                    "Could not return the credit to your balance. Order was not cancelled.",
                );
            }

            const creditRows = await run(
                connection,
                "SELECT creditBalance FROM marketplaceusers WHERE id = ?",
                [userId],
            );
            if (creditRows && creditRows.length > 0) {
                newCreditBalance = parseFloat(creditRows[0].creditBalance || 0);
            }
        }

        // 4a. Transaction tracking: whenever a paid order (isPaid = 1) is
        // cancelled through confirmation, record processorders.id, amount, and note.
        // Runs on the same connection so failures roll back the entire cancel.
        if (Number(order.isPaid) === 1) {
            const rawOrderAmount = parseFloat(order.amount);
            const rawPaidSum = round2(
                (parseFloat(order.creditPaid) || 0) +
                    (parseFloat(order.moneyPaid) || 0),
            );
            const transactionAmount =
                Number.isFinite(rawOrderAmount) && rawOrderAmount > 0
                    ? round2(rawOrderAmount)
                    : rawPaidSum > 0
                      ? rawPaidSum
                      : round2(refundCreditAmount);

            await run(
                connection,
                `INSERT INTO returncanceltransaction (orderId, amount, note, createdAt)
                 VALUES (?, ?, ?, NOW())`,
                [
                    pOrderId,
                    transactionAmount,
                    "The customer voluntarily cancelled the order.",
                ],
            );
        }

        // 5. Notifications (failures are logged but don't block the cancel)
        const invNoDisplay = invNo || `ORD-${actualOrderId}`;
        const notifMsg = `Your order #${invNoDisplay} has been cancelled successfully.`;

        try {
            const notifInsertRes = await run(
                connection,
                `INSERT INTO ordernotfication (orderId, Title, message, isRead, createdAt)
                 VALUES (?, 'Order Cancelled', ?, 0, NOW())`,
                [pOrderId, notifMsg],
            );
            if (notifInsertRes?.insertId) {
                markNotificationDispatched(notifInsertRes.insertId);
                recordDispatchedNotificationDao(notifInsertRes.insertId).catch(() => { });
            }
        } catch (notifErr) {
            console.error("❌ Error inserting ordernotfication on cancel:", notifErr);
        }

        try {
            const updateDashResult = await run(
                connection,
                `UPDATE dashnotification
                 SET title = 'Order is Cancelled', readStatus = 0, createdAt = NOW()
                 WHERE orderId = ?`,
                [pOrderId],
            );

            if (!updateDashResult || updateDashResult.affectedRows === 0) {
                await run(
                    connection,
                    `INSERT INTO dashnotification (orderId, title, readStatus, createdAt)
                     VALUES (?, 'Order is Cancelled', 0, NOW())`,
                    [pOrderId],
                );
            }
        } catch (dashErr) {
            console.error("❌ Error updating dashnotification on cancel:", dashErr);
        }

        await commit(connection);

        // Sales Dash real-time notification
        try {
            const salesdashNotificationService = require("../services/salesdash-notification-service");
            if (
                typeof salesdashNotificationService?.notifySalesDashOrderCancelled ===
                "function"
            ) {
                salesdashNotificationService
                    .notifySalesDashOrderCancelled(pOrderId, invNoDisplay)
                    .catch((err) => {
                        console.warn(
                            "⚠️ [CancelBeforeConfirm] SalesDash notification error:",
                            err?.message,
                        );
                    });
            }
        } catch (sdErr) {
            console.warn(
                "⚠️ [CancelBeforeConfirm] SalesDash notification setup error:",
                sdErr?.message,
            );
        }

        // Polygon customer app push notification (Expo/FCM) & Socket.IO
        try {
            const polygonNotificationService = require("../services/polygon-notification-service");
            if (
                typeof polygonNotificationService?.notifyPolygonOrderCancelled ===
                "function"
            ) {
                await polygonNotificationService
                    .notifyPolygonOrderCancelled(pOrderId, invNoDisplay, userId);
            }
        } catch (polyErr) {
            console.warn(
                "⚠️ [CancelBeforeConfirm] Polygon customer notification setup error:",
                polyErr?.message,
            );
        }

        return {
            success: true,
            orderId: actualOrderId,
            processOrderId: pOrderId,
            invoiceNo: invNo,
            status: "Cancelled",
            refundCreditAmount,
            newCreditBalance,
            message:
                refundCreditAmount > 0
                    ? `Order cancelled. Rs. ${refundCreditAmount.toFixed(2)} added to your credit balance.`
                    : "Order cancelled successfully.",
        };
    } catch (err) {
        await rollback(connection);
        throw err;
    } finally {
        connection.release();
    }
};
