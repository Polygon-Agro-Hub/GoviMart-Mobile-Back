const db = require("../startup/database");
const QRCode = require("qrcode");
const uploadFileToS3 = require("../middlewares/s3upload");

const PACKAGE_VALIDITY_WEEKS = [52, 26, 13, 12]; // 12 / 6 / 3 months  => Package Subscription
const RECURRING_VALIDITY_WEEKS = [2, 3, 4]; // weeks              => Recurring Order

const resolveSubscriptionType = (scheduleType, validityPeriod, ordType = null) => {
    const vp = parseInt(validityPeriod, 10);
    const ot = String(ordType || "").trim().toLowerCase();
    if (ot === "subcription" || ot === "subscription" || PACKAGE_VALIDITY_WEEKS.includes(vp)) {
        return "Package";
    }
    if (RECURRING_VALIDITY_WEEKS.includes(vp)) return "Recurring";

    // fallback when validityPeriod is missing — support any non-"One Time" recurring scheduleType
    const st = String(scheduleType || "").trim().toLowerCase();
    if (st && st !== "one time" && st !== "one time order") return "Recurring";
    return "One Time";
};

const resolveSubscriptionPackagePrice = (
    pkg,
    { validityPeriod = null, ordType = null, scheduleType = null } = {},
) => {
    if (!pkg) return null;
    const subscriptionType = resolveSubscriptionType(scheduleType, validityPeriod, ordType);
    const vp = parseInt(validityPeriod, 10);

    if (subscriptionType === "Package") {
        let tierPrice = null;
        if (vp === 12 || vp === 13) tierPrice = pkg.quarterlyPrice;
        else if (vp === 26) tierPrice = pkg.halfYearPrice;
        else if (vp === 52) tierPrice = pkg.annualPrice;
        else tierPrice = pkg.packageFee;

        if (tierPrice == null || tierPrice === "") return null;
        const parsed = parseFloat(tierPrice);
        return Number.isNaN(parsed) ? null : parsed;
    }

    if (pkg.packageFee == null || pkg.packageFee === "") return null;
    const parsedFee = parseFloat(pkg.packageFee);
    return Number.isNaN(parsedFee) ? null : parsedFee;
};

const buildPlanLabel = (subscriptionType, validityPeriod) => {
    const vp = parseInt(validityPeriod, 10);
    if (!vp) return null;
    if (subscriptionType === "Package") {
        const months = { 52: 12, 26: 6, 13: 3 ,12: 3}[vp];
        return months ? `${months} Months` : `${vp} Weeks`;
    }
    return `${vp} Weeks`;
};

const DAY_CODE_TO_NAME = {
    Mo: "Monday",
    Tu: "Tuesday",
    We: "Wednesday",
    Th: "Thursday",
    Fr: "Friday",
    Sa: "Saturday",
    Su: "Sunday",
};
const WEEK_DAY_ORDER = Object.values(DAY_CODE_TO_NAME);

const parseSelectedDays = (raw) => {
    if (!raw) return [];

    let list = [];
    if (Array.isArray(raw)) {
        list = raw.map(String);
    } else {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) list = parsed.map(String);
            else if (typeof parsed === "string") list = [parsed];
        } catch (_) {
            list = String(raw)
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean);
        }
    }

    const names = list.map((d) => {
        const t = String(d).trim();
        const key = t.charAt(0).toUpperCase() + t.charAt(1).toLowerCase();
        return DAY_CODE_TO_NAME[key] || t; // "Tu" / "Tuesday" / "tue" -> "Tuesday"
    });

    return Array.from(new Set(names)).sort(
        (a, b) => WEEK_DAY_ORDER.indexOf(a) - WEEK_DAY_ORDER.indexOf(b),
    );
};

const PAUSE_MAX_DATES = 4; // max delivery dates that can be paused
const PAUSE_MIN_LEAD_DAYS = 3; // a date must be MORE than today + 3 days away
const COLOMBO_TZ = "Asia/Colombo";

// "2026-12-16" stays as is; ISO timestamps / Dates are converted to the Colombo calendar day
const toColomboDateStr = (value) => {
    if (!value) return null;
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
        return value.trim();
    }
    const d = value instanceof Date ? value : new Date(value);
    if (isNaN(d.getTime())) return null;
    return d.toLocaleDateString("en-CA", { timeZone: COLOMBO_TZ }); // YYYY-MM-DD
};

const addDaysToDateStr = (dateStr, days) => {
    const d = new Date(`${dateStr}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
};

// allSheduleDates may be a JSON string, an array, a comma list, or objects like { date }
const parseScheduleDates = (raw) => {
    if (!raw) return [];
    let list = [];
    if (Array.isArray(raw)) {
        list = raw;
    } else if (typeof raw === "string") {
        try {
            const parsed = JSON.parse(raw);
            list = Array.isArray(parsed) ? parsed : [parsed];
        } catch (_) {
            list = raw.split(",").map((s) => s.trim()).filter(Boolean);
        }
    } else {
        list = [raw];
    }

    const normalized = list
        .map((v) =>
            toColomboDateStr(
                v && typeof v === "object" && !(v instanceof Date) ? v.date || v.dateStr : v,
            ),
        )
        .filter(Boolean);

    return Array.from(new Set(normalized)).sort();
};

// Dates strictly after (today + leadDays), not already paused, oldest first.
// The list itself ends at the subscription's last delivery date.
const computePausableDates = ({
    allDates,
    pausedDates = [],
    today,
    leadDays = PAUSE_MIN_LEAD_DAYS,
}) => {
    const cutoff = addDaysToDateStr(today, leadDays);
    const paused = new Set(pausedDates);
    return allDates.filter((d) => d > cutoff && !paused.has(d));
};

const httpError = (statusCode, message) =>
    Object.assign(new Error(message), { statusCode });

/**
 * Verify that the cart belongs to the authenticated user.
 */
exports.validateCartDao = (cartId, userId) => {
    return new Promise((resolve, reject) => {
        const sql = `SELECT id FROM cart WHERE id = ? AND userId = ?`;
        db.collectionofficer.query(sql, [cartId, userId], (err, results) => {
            if (err) return reject(err);
            resolve(results.length > 0);
        });
    });
};

/**
 * Look up the most recent order placed by this user within maxAgeMinutes.
 * Used for network retry reconciliation when cart has already been cleared.
 */
exports.getRecentOrderByUserDao = (userId, maxAgeMinutes = 15) => {
    return new Promise((resolve, reject) => {
        const sql = `
            SELECT 
                o.id AS orderId,
                po.id AS processOrderId,
                po.invNo AS invoiceNumber,
                COALESCE(po.fullTotal, po.total, 0) AS total,
                o.createdAt
            FROM orders o
            LEFT JOIN processorders po ON o.id = po.orderId
            WHERE o.userId = ? 
              AND (
                o.createdAt >= NOW() - INTERVAL ? MINUTE
                OR TIMESTAMPDIFF(MINUTE, o.createdAt, NOW()) <= ?
              )
            ORDER BY o.id DESC, po.id ASC
            LIMIT 1
        `;
        db.collectionofficer.query(
            sql,
            [userId, maxAgeMinutes, maxAgeMinutes],
            (err, results) => {
                if (err) return reject(err);
                resolve(results.length > 0 ? results[0] : null);
            },
        );
    });
};

/**
 * Upcoming dates the customer can pause (max 4) + the order that follows them.
 */
exports.getPausableDatesDao = async (orderId, userId) => {
    if (!orderId || !userId) throw httpError(400, "Invalid orderId or userId");

    const promiseDb = db.collectionofficer.promise();

    const [rows] = await promiseDb.query(
        `SELECT o.id AS orderId, os.grpStatus AS grpStatus, os.allSheduleDates AS allSheduleDates
         FROM orders o
         JOIN ordersubcriptions os ON os.orderId = o.id
         WHERE o.id = ? AND o.userId = ?
         LIMIT 1`,
        [orderId, userId],
    );
    if (!rows || rows.length === 0) {
        throw httpError(404, "Subscription order not found");
    }
    const sub = rows[0];

    const [pausedRows] = await promiseDb.query(
        `SELECT DATE_FORMAT(pauseDate, '%Y-%m-%d') AS pauseDate
         FROM orderpauseddates WHERE orderId = ?`,
        [orderId],
    );

    const status = sub.grpStatus || "Active";
    const canPause = String(status).toLowerCase() === "active";

    const allDates = parseScheduleDates(sub.allSheduleDates);
    const today = toColomboDateStr(new Date());
    const eligible = canPause
        ? computePausableDates({
            allDates,
            pausedDates: (pausedRows || []).map((r) => r.pauseDate),
            today,
        })
        : [];

    return {
        orderId: String(sub.orderId),
        status,
        canPause,
        validUntil: allDates.length ? allDates[allDates.length - 1] : null,
        maxPause: PAUSE_MAX_DATES,
        dates: eligible.slice(0, PAUSE_MAX_DATES),
        nextOrderDate: eligible[PAUSE_MAX_DATES] || null, // the order after the pausable ones
    };
};

/**
 * Insert one orderpauseddates row per date and set ordersubcriptions.grpStatus = 'Paused'
 * (single transaction; the subscription row is locked while we validate).
 */
exports.pauseOrdersDao = async (orderId, userId, pauseDates) => {
    const id = Number(orderId);
    if (!Number.isInteger(id) || id <= 0 || !userId) {
        throw httpError(400, "Invalid orderId or userId");
    }
    if (!Array.isArray(pauseDates) || pauseDates.length === 0) {
        throw httpError(400, "Select at least one delivery date to pause");
    }

    const requested = pauseDates.map((d) => toColomboDateStr(d));
    if (requested.some((d) => !d)) throw httpError(400, "Invalid pause date");
    const uniqueRequested = Array.from(new Set(requested)).sort();
    if (uniqueRequested.length > PAUSE_MAX_DATES) {
        throw httpError(400, `You can pause a maximum of ${PAUSE_MAX_DATES} orders`);
    }

    const connection = await db.collectionofficer.promise().getConnection();
    try {
        await connection.beginTransaction();

        const [rows] = await connection.query(
            `SELECT o.id AS orderId, os.grpStatus AS grpStatus, os.allSheduleDates AS allSheduleDates
             FROM orders o
             JOIN ordersubcriptions os ON os.orderId = o.id
             WHERE o.id = ? AND o.userId = ?
             LIMIT 1
             FOR UPDATE`,
            [id, userId],
        );
        if (!rows || rows.length === 0) {
            throw httpError(404, "Subscription order not found");
        }
        const sub = rows[0];

        const status = sub.grpStatus || "Active";
        if (String(status).toLowerCase() !== "active") {
            throw httpError(409, `This subscription is already ${status}`);
        }

        const [pausedRows] = await connection.query(
            `SELECT DATE_FORMAT(pauseDate, '%Y-%m-%d') AS pauseDate
             FROM orderpauseddates WHERE orderId = ?`,
            [id],
        );

        const allowed = computePausableDates({
            allDates: parseScheduleDates(sub.allSheduleDates),
            pausedDates: (pausedRows || []).map((r) => r.pauseDate),
            today: toColomboDateStr(new Date()),
        }).slice(0, PAUSE_MAX_DATES);

        const invalid = uniqueRequested.filter((d) => !allowed.includes(d));
        if (invalid.length > 0) {
            throw httpError(
                400,
                `These dates can no longer be paused: ${invalid.join(", ")}`,
            );
        }

        // one row per pause date, same orderId
        await connection.query(
            `INSERT INTO orderpauseddates (orderId, pauseDate) VALUES ?`,
            [uniqueRequested.map((d) => [id, d])],
        );

        await connection.query(
            `UPDATE ordersubcriptions SET grpStatus = 'Paused' WHERE orderId = ?`,
            [id],
        );

        await connection.commit();
        return { orderId: String(id), status: "Paused", pausedDates: uniqueRequested };
    } catch (err) {
        try {
            await connection.rollback();
        } catch (_) {
            /* ignore rollback errors */
        }
        throw err;
    } finally {
        connection.release();
    }
};

/**
 * Check if any cart items (products or packages) are no longer available.
 */
exports.checkCartItemsAvailabilityDao = (cartId) => {
    return new Promise((resolve, reject) => {
        const productSql = `
            SELECT COUNT(*) AS disabledCount
            FROM cartadditionalitems cai
            JOIN marketplaceitems mi ON cai.productId = mi.id
            WHERE cai.cartId = ? AND mi.isEnable = 0
        `;
        const packageSql = `
            SELECT COUNT(*) AS invalidCount
            FROM cartpackage cp
            JOIN marketplacepackages mp ON cp.packageId = mp.id
            WHERE cp.cartId = ? AND (mp.isValid = 0 OR mp.status = 'Disabled')
        `;
        Promise.all([
            new Promise((res, rej) => {
                db.collectionofficer.query(productSql, [cartId], (err, r) => {
                    if (err) return rej(err);
                    res(r[0].disabledCount);
                });
            }),
            new Promise((res, rej) => {
                db.collectionofficer.query(packageSql, [cartId], (err, r) => {
                    if (err) return rej(err);
                    res(r[0].invalidCount);
                });
            }),
        ])
            .then(([disabledCount, invalidCount]) => {
                resolve({
                    hasUnavailableItems: disabledCount > 0 || invalidCount > 0,
                    disabledCount,
                    invalidCount,
                });
            })
            .catch(reject);
    });
};

/**
 * Fetch all cart items (products + packages) for order creation.
 */
exports.getCartItemsForOrderDao = (cartId) => {
    return new Promise((resolve, reject) => {
        const productsSql = `
            SELECT productId, qty, unit, 'additional' AS itemType
            FROM cartadditionalitems WHERE cartId = ?
        `;
        const packagesSql = `
            SELECT packageId, qty, 'package' AS itemType
            FROM cartpackage WHERE cartId = ?
        `;
        Promise.all([
            new Promise((res, rej) => {
                db.collectionofficer.query(productsSql, [cartId], (err, r) => {
                    if (err) return rej(err);
                    res(r);
                });
            }),
            new Promise((res, rej) => {
                db.collectionofficer.query(packagesSql, [cartId], (err, r) => {
                    if (err) return rej(err);
                    res(r);
                });
            }),
        ])
            .then(([products, packages]) => resolve([...products, ...packages]))
            .catch(reject);
    });
};

exports.createOrderWithTransactionDao = (connection, orderData) => {
    return new Promise((resolve, reject) => {
        const {
            userId,
            delivaryMethod,
            centerId,
            buildingType,
            title,
            fullName,
            phonecode1,
            phone1,
            phonecode2,
            phone2,
            isCoupon,
            couponValue,
            couponType,
            total, // ignored: total is recalculated below as fullTotal + discount
            fullTotal,
            discount,
            sheduleType,
            sheduleDate,
            sheduleTime,
            validityPeriod,
            validityWeeks,
            selectedDays,
            recurringDays,
            isPackage,
            latitude,
            longitude,
            companycenterId,
            deliveryCharge,
            isFinalizeImdt,
            ordType = "Regular",
        } = orderData;

        const normalizedOrdType = ["subscription", "subcription"].includes(
            String(ordType || "").trim().toLowerCase(),
        )
            ? "Subscription"
            : "Regular";

        // ── orders.total = fullTotal + discount ───────────────────────────────
        const parsedFullTotal = parseFloat(fullTotal) || 0;
        const parsedDiscount = parseFloat(discount) || 0;
        const orderTotal = parseFloat(
            (parsedFullTotal + parsedDiscount).toFixed(2),
        );

        const formatMethod = (m) => {
            if (!m) return m;
            if (m.toLowerCase() === "home") return "Delivery";
            return m.charAt(0).toUpperCase() + m.slice(1).toLowerCase();
        };
        const formatType = (t) => {
            if (!t) return t;
            return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
        };

        const formattedMethod = formatMethod(delivaryMethod);
        const formattedBuildingType = formatType(buildingType);
        const isPickup =
            delivaryMethod && delivaryMethod.toLowerCase() === "pickup";

        // Normalize schedule type
        let normalizedScheduleType = "One Time";
        if (sheduleType === "Once a Week" || sheduleType === "Twice a Week") {
            normalizedScheduleType = sheduleType;
        } else if (sheduleType === "One Time" || sheduleType === "One Time Order") {
            normalizedScheduleType = "One Time";
        }

        const isRecurring =
            normalizedScheduleType === "Once a Week" ||
            normalizedScheduleType === "Twice a Week";
        const parsedValidityPeriod = isRecurring
            ? parseInt(validityPeriod || validityWeeks, 10) || null
            : null;
        const daysToStore = selectedDays || recurringDays;
        const parsedSelectedDays =
            isRecurring && daysToStore
                ? typeof daysToStore === "string"
                    ? daysToStore
                    : JSON.stringify(daysToStore)
                : null;

        const insertOrder = (assignCoMCenId) => {
            const sql = `
                INSERT INTO orders (
                    userId, orderApp, ordType, delivaryMethod, centerId, buildingType,
                    title, fullName, phonecode1, phone1, phonecode2, phone2,
                    sheduleType, validityPeriod, selectedDays, sheduleTime,
                    isPackage, isFinalizeImdt, latitude, longitude, assignCoMCenId
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `;
            const values = [
                userId,
                "Marketplace",
                normalizedOrdType,
                formattedMethod,
                centerId || null,
                formattedBuildingType || null,
                title,
                fullName,
                phonecode1,
                phone1,
                phonecode2 || null,
                phone2 || null,
                normalizedScheduleType,
                parsedValidityPeriod,
                parsedSelectedDays,
                sheduleTime || null,
                isPackage ? 1 : 0,
                isFinalizeImdt ? 1 : 0,
                latitude ? parseFloat(latitude) : null,
                longitude ? parseFloat(longitude) : null,
                assignCoMCenId,
            ];
            connection.query(sql, values, (err, results) => {
                if (err) return reject(err);
                resolve(results.insertId);
            });
        };

        if (isPickup) {
            if (!centerId)
                return reject(new Error("centerId is required for pickup orders"));
            const lookupSql = `
                SELECT id FROM collection_officer.distributedcompanycenter
                WHERE centerId = ? LIMIT 1
            `;
            connection.query(lookupSql, [centerId], (err, rows) => {
                if (err) return reject(err);
                if (!rows || rows.length === 0) {
                    return reject(
                        new Error(
                            `No distributedcompanycenter mapping for centerId ${centerId}`,
                        ),
                    );
                }
                insertOrder(rows[0].id);
            });
        } else {
            insertOrder(companycenterId || null);
        }
    });
};

/**
 * Insert order address (house or apartment) within a transaction.
 */
exports.createOrderAddressWithTransactionDao = (
    connection,
    orderId,
    addressData,
    buildingType,
) => {
    return new Promise((resolve, reject) => {
        if (buildingType === "apartment") {
            const {
                buildingNo,
                buildingName,
                unitNo,
                floorNo,
                houseNo,
                streetName,
                city,
                saveAs,
            } = addressData;
            const sql = `
                INSERT INTO orderapartment (orderId, saveAs, buildingNo, buildingName, unitNo, floorNo, houseNo, streetName, city)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `;
            connection.query(
                sql,
                [
                    orderId,
                    saveAs || null,
                    buildingNo,
                    buildingName,
                    unitNo,
                    floorNo,
                    houseNo || null,
                    streetName,
                    city,
                ],
                (err, r) => {
                    if (err) return reject(err);
                    resolve(r.insertId);
                },
            );
        } else if (buildingType === "house") {
            const { houseNo, streetName, city, saveAs } = addressData;
            const sql = `INSERT INTO orderhouse (orderId, saveAs, houseNo, streetName, city) VALUES (?, ?, ?, ?, ?)`;
            connection.query(
                sql,
                [orderId, saveAs || null, houseNo, streetName, city],
                (err, r) => {
                    if (err) return reject(err);
                    resolve(r.insertId);
                },
            );
        } else {
            reject(new Error("Invalid building type"));
        }
    });
};

/**
 * Insert processorders row (invoice number via stored procedure) within a transaction.
 * QR code upload intentionally skipped for mobile.
 */
exports.createProcessOrderWithTransactionDao = (
    connection,
    processOrderData,
) => {
    return new Promise((resolve, reject) => {
        const {
            orderId,
            paymentMethod,
            isPaid,
            amount,
            creditPaid,
            moneyPaid,
            status,
            sheduleDate,
            isConfirmed = 0, // <-- NEW: EPSD auto-confirm flag
            isCoupon = 0,
            couponId = null,
            couponType = null,
            couponValue = 0.0,
            total = null,
            fullTotal = null,
            discount = null,
            deliveryCharge = null,
            skipQrCode = false,
        } = processOrderData;

        const normalizeCouponType = (type) => {
            if (!type) return null;
            if (String(type).trim().toLowerCase() === "free delivary") {
                return "Free Delivery";
            }
            return type;
        };

        const formatMethod = (m) => {
            if (!m) return m;
            return m.charAt(0).toUpperCase() + m.slice(1).toLowerCase();
        };

        const generateAndUploadQRCode = async (invoiceNum) => {
            try {
                const qrCodeBuffer = await QRCode.toBuffer(invoiceNum, {
                    errorCorrectionLevel: "H",
                    type: "png",
                    width: 300,
                    margin: 1,
                });

                const qrCodeUrl = await uploadFileToS3(
                    qrCodeBuffer,
                    `qr-${invoiceNum}.png`,
                    "qrcodes/invoices",
                );

                return qrCodeUrl;
            } catch (error) {
                console.error("❌ Error generating or uploading QR code:", error);
                return null;
            }
        };

        const generateInvoiceNumberOnPool = () =>
            new Promise((resInv, rejInv) => {
                db.collectionofficer.getConnection((poolErr, invConn) => {
                    if (poolErr) return rejInv(poolErr);
                    // Run stored procedure on its own pool connection because
                    // generate_invoice_number executes START TRANSACTION / COMMIT,
                    // which would otherwise implicitly commit the caller's outer tx.
                    invConn.query("CALL `generate_invoice_number`(@new_inv_no)", [], (err) => {
                        if (err) {
                            invConn.release();
                            return rejInv(err);
                        }
                        invConn.query("SELECT @new_inv_no AS inv_no", [], (err2, rows) => {
                            invConn.release();
                            if (err2) return rejInv(err2);
                            const invNo = rows?.[0]?.inv_no;
                            if (!invNo) return rejInv(new Error("Failed to generate invoice number"));
                            resInv(invNo);
                        });
                    });
                });
            });

        // Generate invoice number on a separate connection to preserve outer tx atomicity
        generateInvoiceNumberOnPool()
            .then((invNo) => {
                const qrPromise = skipQrCode
                    ? Promise.resolve(null)
                    : generateAndUploadQRCode(invNo);
                return qrPromise.then((qrCodeUrl) => {
                    const formattedMethod = formatMethod(paymentMethod);
                    const normalized = formattedMethod
                        ? formattedMethod.toLowerCase()
                        : "";

                    const rawCreditPaid = parseFloat(creditPaid) || 0;
                    const rawMoneyPaid = parseFloat(moneyPaid) || 0;
                    const rawAmount = parseFloat(amount) || 0;

                    let finalMethod = formattedMethod;
                    let finalIsPaid = 0;
                    let finalAmount = 0; // only set for full card-only payment
                    let finalMoneyPaid = 0; // only set for full card-only payment
                    let finalCreditPaid = rawCreditPaid;

                    const is100PercentCredit =
                        rawCreditPaid > 0 &&
                        rawAmount > 0 &&
                        rawCreditPaid >= rawAmount - 0.01;
                    const isCardMethod =
                        normalized === "card" ||
                        normalized === "payhere" ||
                        normalized === "credit";

                    if (is100PercentCredit) {
                        finalMethod = "Card";
                        finalIsPaid = 1;
                        finalAmount = rawAmount;
                        finalCreditPaid = rawCreditPaid;
                        finalMoneyPaid = 0;
                    } else if (isCardMethod) {
                        finalMethod = "Card";
                        if (Number(isPaid) === 1) {
                            finalIsPaid = 1;
                            finalAmount = rawAmount;
                            finalCreditPaid = rawCreditPaid;
                            finalMoneyPaid = rawMoneyPaid;
                        } else {
                            // Not earliest date / payment postponed to delivery date
                            finalIsPaid = 0;
                            finalAmount = 0.0;
                            finalCreditPaid = rawCreditPaid;
                            finalMoneyPaid = 0.0;
                        }
                    } else {
                        // Cash (with or without partial credit)
                        finalMethod = "Cash";
                        finalIsPaid = 0;
                        finalAmount = 0;
                        finalMoneyPaid = 0;
                    }

                    // 20 columns => 20 placeholders / 20 values
                    const sql = `
                            INSERT INTO processorders (
                                orderId, invNo, paymentMethod,
                                isPaid, amount, creditPaid, moneyPaid, status, reportStatus, qrCode, sheduleDate,
                                isConfirmed,
                                isCoupon, couponId, couponType, couponValue, total, fullTotal, discount, deliveryCharge
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        `;
                    const values = [
                        orderId,
                        invNo,
                        finalMethod,
                        finalIsPaid,
                        finalAmount,
                        finalCreditPaid,
                        finalMoneyPaid,
                        status || "Ordered",
                        null,
                        qrCodeUrl,
                        sheduleDate ? new Date(sheduleDate) : null,
                        Number(isConfirmed) === 1 ? 1 : 0, // <-- NEW
                        isCoupon ? 1 : 0,
                        isCoupon && couponId ? Number(couponId) : null,
                        isCoupon ? normalizeCouponType(couponType) : null,
                        parseFloat(couponValue) || 0,
                        total !== null ? parseFloat(total) : null,
                        fullTotal !== null ? parseFloat(fullTotal) : null,
                        discount !== null ? parseFloat(discount) : null,
                        deliveryCharge !== null ? parseFloat(deliveryCharge) : null,
                    ];

                    connection.query(sql, values, (err3, insertResult) => {
                        if (err3) {
                            if (
                                err3.code === "ER_DUP_ENTRY" &&
                                err3.message.includes("invNo")
                            ) {
                                // Retry on duplicate invoice number (race condition)
                                return exports
                                    .createProcessOrderWithTransactionDao(
                                        connection,
                                        processOrderData,
                                    )
                                    .then(resolve)
                                    .catch(reject);
                            }
                            return reject(err3);
                        }
                        resolve({ insertId: insertResult.insertId, invNo, qrCodeUrl });
                    });
                });
            })
            .catch(reject);
    });
};

/**
 * Insert a record into ordersubcriptions for a recurring or subscription order within a transaction.
 */
exports.createOrderSubscriptionWithTransactionDao = (
    connection,
    subscriptionData,
) => {
    return new Promise((resolve, reject) => {
        const {
            orderId,
            lastSheduleDate,
            allSheduleDates = null,
            allocatedAmount = null,
            usedallocated = null,
            packPrice = null,
            ordCount = 0,
            remainOrdCount = 0,
            grpStatus = "Active",
        } = subscriptionData;

        const serializedScheduleDates =
            allSheduleDates == null
                ? null
                : typeof allSheduleDates === "string"
                  ? allSheduleDates
                  : JSON.stringify(allSheduleDates);

        const sql = `
            INSERT INTO ordersubcriptions (
                orderId, lastSheduleDate, allSheduleDates, allocatedAmount, usedallocated, packPrice, ordCount, remainOrdCount, grpStatus
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        const values = [
            orderId,
            lastSheduleDate ? new Date(lastSheduleDate) : null,
            serializedScheduleDates,
            allocatedAmount !== null && allocatedAmount !== undefined
                ? parseFloat(allocatedAmount)
                : null,
            usedallocated !== null && usedallocated !== undefined
                ? parseFloat(usedallocated)
                : null,
            packPrice !== null && packPrice !== undefined
                ? parseFloat(packPrice)
                : null,
            Math.max(0, parseInt(ordCount, 10) || 0),
            Math.max(0, parseInt(remainOrdCount, 10) || 0),
            grpStatus || "Active",
        ];

        connection.query(sql, values, (err, result) => {
            if (err) return reject(err);
            resolve(result.insertId);
        });
    });
};

/**
 * Deduct used credit balance from marketplaceusers within transaction.
 */
exports.deductUserCreditBalanceWithTransactionDao = (
    connection,
    userId,
    creditAmount,
) => {
    return new Promise((resolve, reject) => {
        const sql = `
            UPDATE marketplaceusers
            SET creditBalance = GREATEST(0, creditBalance - ?)
            WHERE id = ?
        `;
        connection.query(sql, [creditAmount, userId], (err, result) => {
            if (err) return reject(err);
            resolve(result);
        });
    });
};

/**
 * Insert all order items (products + packages) within a transaction.
 */
exports.saveOrderItemsWithTransactionDao = (
    connection,
    orderId,
    processOrderId,
    items,
) => {
    return new Promise((resolve, reject) => {
        const promises = items.map((item) => {
            if (item.itemType === "additional") {
                return exports.saveOrderAdditionalItemWithTransactionDao(
                    connection,
                    orderId,
                    item,
                    processOrderId,
                );
            } else if (item.itemType === "package") {
                return exports.saveOrderPackageWithTransactionDao(
                    connection,
                    processOrderId,
                    item,
                );
            }
            return Promise.resolve();
        });
        Promise.all(promises)
            .then(() => resolve())
            .catch(reject);
    });
};

exports.saveOrderAdditionalItemWithTransactionDao = (
    connection,
    orderId,
    itemData,
    proOrderId = null,
) => {
    return new Promise((resolve, reject) => {
        const { productId, qty, unit } = itemData;

        const priceSql = `SELECT normalPrice, discount, unitType FROM marketplaceitems WHERE id = ?`;
        connection.query(priceSql, [productId], (err, rows) => {
            if (err) return reject(err);
            if (!rows.length)
                return reject(new Error(`Product ${productId} not found`));

            const { normalPrice, discount } = rows[0];
            const normalPerKg = parseFloat(normalPrice) || 0;
            const discountPerKg = parseFloat(discount) || 0;

            let qtyInKg, calcNormal, calcDiscount, calcPrice;
            if (unit.toLowerCase() === "kg") {
                qtyInKg = parseFloat(qty);
            } else {
                qtyInKg = parseFloat(qty) / 1000;
            }
            calcNormal = normalPerKg * qtyInKg;
            calcDiscount = discountPerKg * qtyInKg;
            calcPrice = calcNormal - calcDiscount;

            const sql = `
                INSERT INTO orderadditionalitems (proOrderId, productId, qty, unit, normalPrice, price, discount)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `;
            connection.query(
                sql,
                [
                    proOrderId || null,
                    productId,
                    qty,
                    unit,
                    calcNormal,
                    calcPrice,
                    calcDiscount,
                ],
                (err2, r) => {
                    if (err2) return reject(err2);
                    resolve(r.insertId);
                },
            );
        });
    });
};

exports.saveOrderPackageWithTransactionDao = (
    connection,
    processOrderId,
    packageData,
) => {
    return new Promise((resolve, reject) => {
        const { packageId, qty } = packageData;
        const sql = `INSERT INTO orderpackage (orderId, packageId, qty) VALUES (?, ?, ?)`;
        connection.query(sql, [processOrderId, packageId, qty || 1], (err, r) => {
            if (err) return reject(err);
            resolve(r.insertId);
        });
    });
};

/**
 * Clear the cart after successful order creation (outside transaction, best-effort).
 */
exports.clearCartAfterOrderDao = (cartId) => {
    return new Promise((resolve, reject) => {
        db.collectionofficer.query(
            `DELETE FROM cartadditionalitems WHERE cartId = ?`,
            [cartId],
            (err) => {
                if (err) return reject(err);
                db.collectionofficer.query(
                    `DELETE FROM cartpackage WHERE cartId = ?`,
                    [cartId],
                    (err2) => {
                        if (err2) return reject(err2);
                        db.collectionofficer.query(
                            `DELETE FROM cart WHERE id = ?`,
                            [cartId],
                            (err3, r) => {
                                if (err3) return reject(err3);
                                resolve(r.affectedRows > 0);
                            },
                        );
                    },
                );
            },
        );
    });
};

/**
 * Fetch all pickup centres that have a valid distributedcompanycenter mapping.
 */
exports.getPickupCentersDao = () => {
    return new Promise((resolve, reject) => {
        const sql = `
            SELECT
                dc.id AS centerId,
                dc.centerName,
                dc.longitude,
                dc.latitude,
                dc.city,
                dc.district,
                dc.province,
                dc.country
            FROM distributedcenter dc
            WHERE dc.longitude IS NOT NULL
              AND dc.latitude IS NOT NULL
              AND dc.centerName IS NOT NULL
              AND EXISTS (
                  SELECT 1
                  FROM distributedcompanycenter dcc
                  INNER JOIN centerowncity coc ON coc.companyCenterId = dcc.id
                  WHERE dcc.centerId = dc.id
              )
            ORDER BY dc.centerName ASC
        `;
        db.collectionofficer.query(sql, (err, results) => {
            if (err) return reject(err);
            resolve(results);
        });
    });
};

/**
 * Fetch delivery cities with their delivery charge and company centre mapping.
 */
exports.getDeliveryCitiesDao = () => {
    return new Promise((resolve, reject) => {
        const sql = `
            SELECT
                dc.id,
                dc.city,
                dc.charge,
                coc.companyCenterId AS companycenterId,
                dc.createdAt
            FROM deliverycharge dc
            INNER JOIN centerowncity coc ON dc.id = coc.cityId
            ORDER BY dc.city ASC
        `;
        db.collectionofficer.query(sql, (err, results) => {
            if (err) return reject(err);
            resolve(results);
        });
    });
};

exports.getRetailOrderHistoryDao = async (userId) => {
    return new Promise((resolve, reject) => {
        if (!userId) {
            return reject("Invalid userId");
        }

        // One row per processorders record (every invoice) for each order,
        // plus the subscription info of the parent order.
        const orderQuery = `
            SELECT 
                po.id AS orderId,              -- processorders.id (unique per invoice)
                o.id AS parentOrderId,         -- orders.id (group key for recurring orders)
                o.ordType AS ordType,
                o.isPackage AS isPackage,
                po.sheduleDate AS scheduleDate,
                o.createdAt AS createdAt,
                o.sheduleTime AS scheduleTime,
                o.delivaryMethod AS delivaryMethod,
                o.sheduleType AS scheduleType,
                o.validityPeriod AS validityPeriod,
                o.selectedDays AS selectedDays,
                COALESCE(po.discount, 0) AS orderDiscount,
                COALESCE(po.fullTotal, po.total, 0) AS fullTotal,
                po.invNo AS invoiceNo,
                po.status AS processStatus,
                po.isFinalized,
                os.grpStatus AS grpStatus,
                os.lastSheduleDate AS lastSheduleDate,
                os.remainOrdCount AS remainOrdCount,
                os.allocatedAmount AS allocatedAmount,
                os.usedallocated AS usedallocated,
                mp.id AS packageId,
                mp.displayName AS packageName,
                mp.packageFee AS packageFee,
                mp.quarterlyPrice AS quarterlyPrice,
                mp.halfYearPrice AS halfYearPrice,
                mp.annualPrice AS annualPrice
            FROM orders o
            LEFT JOIN processorders po ON o.id = po.orderId
            LEFT JOIN ordersubcriptions os ON os.orderId = o.id
            LEFT JOIN marketplacepackages mp ON mp.id = (
                SELECT op.packageId
                FROM processorders p2
                JOIN orderpackage op ON op.orderId = p2.id
                WHERE p2.orderId = o.id
                ORDER BY p2.id ASC, op.id ASC
                LIMIT 1
            )
            WHERE o.userId = ?
            ORDER BY o.createdAt DESC, po.id DESC
        `;

        db.collectionofficer.query(orderQuery, [userId], (err, orders) => {
            if (err) {
                return reject("Error fetching retail order history: " + err);
            }

            try {
                const normalizedOrders = (orders || []).map((order) => {
                    const fullTotal = parseFloat(order.fullTotal || 0).toFixed(2);
                    const subscriptionType = resolveSubscriptionType(
                        order.scheduleType,
                        order.validityPeriod,
                        order.ordType,
                    );
                    const isSubscription = subscriptionType !== "One Time";
                    const resolvedPkgPrice = isSubscription && order.packageId
                        ? resolveSubscriptionPackagePrice(order, {
                            validityPeriod: order.validityPeriod,
                            ordType: order.ordType,
                            scheduleType: order.scheduleType,
                        })
                        : null;

                    return {
                        // processorders.id (falls back to orders.id if no processorders row yet)
                        orderId: String(order.orderId ?? order.parentOrderId),
                        // orders.id
                        parentOrderId: String(order.parentOrderId),
                        ordType: order.ordType || "Regular",
                        invoiceNo: order.invoiceNo ? String(order.invoiceNo) : "N/A",
                        scheduleDate: order.scheduleDate || "N/A",
                        scheduleTime: order.scheduleTime || "N/A",
                        delivaryMethod: order.delivaryMethod || "N/A",
                        fullTotal: `Rs. ${fullTotal}`,
                        createdAt: order.createdAt || "N/A",
                        processStatus: order.processStatus || "Pending",

                        // ---- subscription info ----
                        scheduleType: order.scheduleType || "One Time",
                        subscriptionType, // "One Time" | "Recurring" | "Package"
                        groupStatus: isSubscription ? order.grpStatus || "Active" : null,
                        validityPeriod: order.validityPeriod
                            ? parseInt(order.validityPeriod, 10)
                            : null,
                        plan: isSubscription
                            ? buildPlanLabel(subscriptionType, order.validityPeriod)
                            : null,
                        selectedDays: isSubscription
                            ? parseSelectedDays(order.selectedDays)
                            : [],
                        ordersUntil: order.lastSheduleDate || null,
                        remainOrdCount:
                            order.remainOrdCount != null
                                ? parseInt(order.remainOrdCount, 10)
                                : null,
                        packageId: order.packageId != null ? Number(order.packageId) : null,
                        packageName: isSubscription ? (order.packageName || null) : null,
                        packagePrice:
                            resolvedPkgPrice != null
                                ? resolvedPkgPrice.toFixed(2)
                                : null,
                    };
                });

                resolve(normalizedOrders);
            } catch (e) {
                reject("Error processing order history: " + e);
            }
        });
    });
};

exports.getRetailOrderByIdDao = async (
    orderId,
    userId,
    processOrderId = null,
) => {
    return new Promise((resolve, reject) => {
        if (!orderId || !userId) {
            return reject("Invalid orderId or userId");
        }

        const effectiveProcessOrderId = processOrderId || orderId;

        // deliveredTime:
        //   - PICKUP   => pickuporders.handOverTime (falls back to processorders.deliveredTime)
        //   - DELIVERY => processorders.deliveredTime
        const orderSql = `
      SELECT 
        o.*, 
        p.id AS processOrderId,
        p.status AS processStatus,
        p.invNo AS invoiceNo,  
        p.paymentMethod,
        p.isPaid,
        p.amount AS processOrderAmount,
        p.creditPaid,
        p.moneyPaid,
        p.curDlvrCharge,
        p.sheduleDate,
        p.packTime,
        p.outDlvrDate,
        CASE
          WHEN UPPER(o.delivaryMethod) = 'PICKUP'
            THEN COALESCE(pko.handOverTime, p.deliveredTime)
          ELSE p.deliveredTime
        END AS deliveredTime,
        p.isCoupon AS isCoupon,
        p.couponType AS couponType,
        p.couponValue AS couponValue,
        p.total AS total,
        p.fullTotal AS fullTotal,
        p.discount AS discount,
        p.deliveryCharge AS deliveryCharge,
        p.isFinalized,
        p.isConfirmed,
        ohf.fee AS returnHandlingFee,
        dro.note AS returnNote,
        rr.rsnEnglish AS returnReason,
        dro.createdAt AS returnTime,
        do_order.id AS driverOrderId,
        do_order.startTime AS driverStartTime,
        do_order.createdAt AS driverCollectedTime,
        CASE 
          WHEN UPPER(o.delivaryMethod) = 'PICKUP' THEN 'PICKUP'
          WHEN UPPER(o.delivaryMethod) = 'DELIVERY' THEN 'DELIVERY'
          ELSE 'UNKNOWN'
        END AS deliveryType
      FROM orders o
      LEFT JOIN processorders p ON o.id = p.orderId
      LEFT JOIN orderhandlingfee ohf ON ohf.orderId = p.id
      LEFT JOIN driverorders do_order ON do_order.orderId = p.id
      LEFT JOIN driverreturnorders dro ON dro.drvOrderId = do_order.id
      LEFT JOIN returnreason rr ON rr.id = dro.returnReasonId
      LEFT JOIN pickuporders pko ON pko.orderId = p.id
      WHERE (p.id = ? OR o.id = ?) AND o.userId = ?
      ORDER BY (p.id = ?) DESC, p.sheduleDate ASC, p.id ASC, pko.id DESC
    `;

        const houseSql = `SELECT * FROM orderhouse WHERE orderId = ?`;
        const apartmentSql = `SELECT * FROM orderapartment WHERE orderId = ?`;

        // Helper: fetch all hold events for a given driverOrderId
        const fetchHoldHistory = (driverOrderId) => {
            return new Promise((res) => {
                if (!driverOrderId) return res([]);
                db.collectionofficer.query(
                    "SELECT dho.id, dho.holdReasonId, dho.restartedTime, " +
                    "dho.createdAt AS holdTime, " +
                    "hr.rsnEnglish AS holdReason, " +
                    "hr.rsnSinhala AS holdReasonSinhala, " +
                    "hr.rsnTamil AS holdReasonTamil " +
                    "FROM driverholdorders dho " +
                    "LEFT JOIN holdreason hr ON hr.id = dho.holdReasonId " +
                    "WHERE dho.drvOrderId = ? ORDER BY dho.id ASC",
                    [driverOrderId],
                    (hErr, hRows) => res(hErr ? [] : hRows || []),
                );
            });
        };

        db.collectionofficer.query(
            orderSql,
            [orderId, orderId, userId, effectiveProcessOrderId],
            (err, orders) => {
                if (err) return reject("Error fetching order: " + err);
                if (!orders || orders.length === 0)
                    return reject("Order not found or unauthorized");

                const order = orders[0];
                if (
                    order.returnReason &&
                    order.returnReason.toLowerCase() === "other" &&
                    order.returnNote
                ) {
                    order.returnReason = order.returnNote;
                }

                // Attach hold history and then resolve
                const resolveWithHolds = (finalOrder) => {
                    fetchHoldHistory(finalOrder.driverOrderId).then((holdHistory) => {
                        finalOrder.holdHistory = holdHistory;
                        resolve(finalOrder);
                    });
                };

                // Handle Pickup Delivery
                if (order.deliveryType === "PICKUP") {
                    const pickupSql = `SELECT * FROM distributedcenter WHERE id = ?`;

                    db.collectionofficer.query(
                        pickupSql,
                        [order.centerId],
                        (err, centers) => {
                            if (err)
                                return reject("Error fetching distributed center: " + err);
                            if (!centers || centers.length === 0)
                                return reject("Distributed center not found");

                            const center = centers[0];

                            order.pickupInfo = {
                                centerId: center.id,
                                centerName: center.centerName || center.name || "Unknown",
                                contact01: center.contact01 || center.phone || "Not Available",
                                address: {
                                    street: center.street || "",
                                    city: center.city || "",
                                    district: center.district || "",
                                    province: center.province || "",
                                    country: center.country || "",
                                    zipCode: center.zipCode || "",
                                },
                                pickupPerson: {
                                    fullName: order.fullName || "Not specified",
                                    phoneCode: order.phoneCode || "+94", // fallback default
                                    phone1: order.phone1 || "Not provided",
                                    phone2: order.phone2 || "Not provided",
                                },
                            };

                            return resolveWithHolds(order);
                        },
                    );

                    // Handle Delivery
                } else if (order.deliveryType === "DELIVERY") {
                    if (order.buildingType === "House") {
                        db.collectionofficer.query(houseSql, [order.id], (err, result) => {
                            if (err) return reject("Error fetching house delivery: " + err);
                            if (!result || result.length === 0)
                                return reject("House delivery address not found");

                            order.deliveryInfo = {
                                buildingType: "House",
                                ...result[0],
                            };
                            return resolveWithHolds(order);
                        });
                    } else if (order.buildingType === "Apartment") {
                        db.collectionofficer.query(
                            apartmentSql,
                            [order.id],
                            (err, result) => {
                                if (err)
                                    return reject("Error fetching apartment delivery: " + err);
                                if (!result || result.length === 0)
                                    return reject("Apartment delivery address not found");

                                const apartmentDetails = result[0]; // Get the apartment delivery details

                                order.deliveryInfo = {
                                    // Delivery address from apartment details
                                    buildingType: apartmentDetails.buildingType || "Apartment",
                                    houseNo: apartmentDetails.houseNo || "--",
                                    street: apartmentDetails.streetName || "--",
                                    city: apartmentDetails.city || "--",
                                    buildingNo: apartmentDetails.buildingNo || "--",
                                    buildingName: apartmentDetails.buildingName || "--",
                                    flatNo: apartmentDetails.unitNo || "--",
                                    floorNo: apartmentDetails.floorNo || "--",
                                    // Receiving person information from retailorder
                                    fullName: order.fullName || "--",
                                    phone: order.phone1
                                        ? `+${order.phonecode1 || ""} ${order.phone1}`
                                        : order.userPhoneNumber
                                            ? `+${order.userPhoneCode || ""} ${order.userPhoneNumber}`
                                            : "N/A", // Use retailorder phone, fallback to marketplaceusers
                                };

                                // Remove the old deliveryAddress field to avoid redundancy
                                delete order.deliveryAddress;
                                resolveWithHolds(order);
                            },
                        );
                    } else {
                        return reject("Invalid buildingType for delivery");
                    }
                } else {
                    return resolveWithHolds(order); // Unknown delivery method
                }
            },
        );
    });
};

exports.getOrderPackageDetailsDao = async (orderId) => {
    return new Promise((resolve, reject) => {
        if (!orderId) {
            return reject(new Error("Invalid orderId"));
        }

        const poSql = `
            SELECT
                po.id,
                po.orderId,
                o.validityPeriod,
                o.ordType,
                o.sheduleType AS scheduleType
            FROM processorders po
            LEFT JOIN orders o ON o.id = po.orderId
            WHERE po.id = ? OR po.orderId = ?
            ORDER BY (po.id = ?) DESC, po.sheduleDate ASC, po.id ASC
            LIMIT 1
        `;
        db.collectionofficer.query(
            poSql,
            [orderId, orderId, orderId],
            (poErr, poRows) => {
                if (poErr) return reject(new Error("Database error: " + poErr.message));

                const poMeta = poRows?.[0] || {};
                const processOrderId = poMeta.id || orderId;
                const actualOrderId = poMeta.orderId || orderId;

                // Select the raw fee components and subscription pricing tiers separately
                const packagesSql = `
              SELECT 
                op.id AS orderPackageId,
                op.orderId,
                op.packageId,
                op.qty AS packageQty,
                op.packingStatus,
                mp.displayName,
                mp.image AS packageImage,
                mp.packageFee AS packageFee,
                mp.quarterlyPrice AS quarterlyPrice,
                mp.halfYearPrice AS halfYearPrice,
                mp.annualPrice AS annualPrice,
                mp.packageFee AS productPrice,
                mp.productPrice AS rawProductPrice,
                mp.packingFee AS rawPackingFee,
                mp.serviceFee AS rawServiceFee,
                (mp.productPrice + mp.packingFee + mp.serviceFee) AS price
              FROM orderpackage op
              JOIN marketplacepackages mp ON op.packageId = mp.id
              WHERE op.orderId = ?
              ORDER BY op.id
            `;

                db.collectionofficer.query(
                    packagesSql,
                    [processOrderId],
                    (err, packRows) => {
                        if (err) {
                            return reject(new Error("Database error: " + err.message));
                        }

                        if (!packRows || packRows.length === 0) {
                            return resolve([]);
                        }

                        packRows.forEach((p) => {
                            const resolved = resolveSubscriptionPackagePrice(p, {
                                validityPeriod: poMeta.validityPeriod,
                                ordType: poMeta.ordType,
                                scheduleType: poMeta.scheduleType,
                            });
                            p.productPrice = resolved != null ? resolved : 0;
                            p.resolvedPackagePrice = resolved;
                            const rawProduct = parseFloat(p.rawProductPrice);
                            const rawPacking = parseFloat(p.rawPackingFee);
                            const rawService = parseFloat(p.rawServiceFee);
                            if (
                                Number.isNaN(rawProduct) ||
                                Number.isNaN(rawPacking) ||
                                Number.isNaN(rawService) ||
                                (rawProduct === 0 && rawPacking === 0 && rawService === 0)
                            ) {
                                console.warn(
                                    ` ⚠️ [getOrderPackageDetailsDao] Suspicious fee data for packageId=${p.packageId} ` +
                                    `(orderPackageId=${p.orderPackageId}): productPrice=${p.rawProductPrice}, ` +
                                    `packingFee=${p.rawPackingFee}, serviceFee=${p.rawServiceFee}`,
                                );
                            }
                        });

                        const opIds = packRows.map((p) => p.orderPackageId);

                        const itemsSql = `
                  SELECT 
                    opi.id,
                    opi.orderPackageId,
                    opi.productType,
                    opi.productId,
                    opi.qty,
                    opi.price,
                    opi.createdAt,
                    mi.displayName AS itemName,
                    mi.unitType,
                    cv.image,
                    pt.typeName
                  FROM orderpackageitems opi
                  LEFT JOIN marketplaceitems mi ON opi.productId = mi.id
                  LEFT JOIN producttypes pt ON opi.productType = pt.id
                  LEFT JOIN plant_care.cropvariety cv ON mi.varietyId = cv.id
                  WHERE opi.orderPackageId IN (?)
                  ORDER BY opi.id ASC, opi.orderPackageId ASC, opi.productType ASC, opi.productId ASC, opi.qty ASC, opi.price ASC, opi.createdAt ASC
                `;

                        db.collectionofficer.query(
                            itemsSql,
                            [opIds],
                            (itemErr, itemRows) => {
                                if (itemErr) {
                                    return reject(
                                        new Error("Database error: " + itemErr.message),
                                    );
                                }

                                const itemsByPackId = {};
                                (itemRows || []).forEach((item) => {
                                    if (!itemsByPackId[item.orderPackageId]) {
                                        itemsByPackId[item.orderPackageId] = [];
                                    }
                                    const unit = item.unitType
                                        ? String(item.unitType).trim()
                                        : "kg";
                                    itemsByPackId[item.orderPackageId].push({
                                        itemName: item.itemName || item.typeName || "Item",
                                        quantity: `${parseFloat(item.qty || 1)} ${unit}`,
                                        image:
                                            item.image ||
                                            "https://images.unsplash.com/photo-1542838132-92c53300491e?w=200",
                                        price: parseFloat(item.price || 0),
                                    });
                                });

                                const fallbackPackIds = packRows
                                    .filter(
                                        (p) =>
                                            !itemsByPackId[p.orderPackageId] ||
                                            itemsByPackId[p.orderPackageId].length === 0,
                                    )
                                    .map((p) => p.packageId);

                                if (fallbackPackIds.length > 0) {
                                    const fallbackSql = `
                          SELECT pd.packageId, pd.qty AS itemQty, pt.typeName
                          FROM packagedetails pd
                          JOIN producttypes pt ON pd.productTypeId = pt.id
                          WHERE pd.packageId IN (?)
                        `;
                                    db.collectionofficer.query(
                                        fallbackSql,
                                        [fallbackPackIds],
                                        (fbErr, fbRows) => {
                                            if (!fbErr && fbRows) {
                                                packRows.forEach((pack) => {
                                                    if (
                                                        !itemsByPackId[pack.orderPackageId] ||
                                                        itemsByPackId[pack.orderPackageId].length === 0
                                                    ) {
                                                        itemsByPackId[pack.orderPackageId] = fbRows
                                                            .filter((r) => r.packageId === pack.packageId)
                                                            .map((r) => ({
                                                                itemName: r.typeName,
                                                                quantity: `${r.itemQty} units`,
                                                                image:
                                                                    "https://images.unsplash.com/photo-1542838132-92c53300491e?w=200",
                                                                price: 0,
                                                            }));
                                                    }
                                                });
                                            }

                                            const packages = buildPackageList(
                                                packRows,
                                                itemsByPackId,
                                            );
                                            resolve(packages);
                                        },
                                    );
                                } else {
                                    const packages = buildPackageList(packRows, itemsByPackId);
                                    resolve(packages);
                                }
                            },
                        );
                    },
                );
            },
        );
    });
};

function buildPackageList(packRows, itemsByPackId) {
    const packages = [];
    packRows.forEach((pack) => {
        const qty = parseInt(pack.packageQty || 1);
        const priceVal = parseFloat(pack.productPrice || 0);
        for (let i = 0; i < qty; i++) {
            packages.push({
                orderPackageId: pack.orderPackageId,
                packageId: pack.packageId,
                displayName: pack.displayName,
                packageImage: pack.packageImage,
                productPrice: `Rs. ${priceVal.toFixed(2)}`,
                priceNum: priceVal,
                packingStatus: pack.packingStatus,
                products: itemsByPackId[pack.orderPackageId] || [],
            });
        }
    });
    return packages;
}

exports.getOrderAdditionalItemsDao = async (orderId, processOrderId = null) => {
    return new Promise((resolve, reject) => {
        if (!orderId && !processOrderId) {
            return reject(new Error("Invalid orderId"));
        }

        const resolveTargetProcessOrderId = () => {
            return new Promise((res) => {
                if (processOrderId) {
                    return res(processOrderId);
                }

                // 1. Check if orderId directly matches orderadditionalitems.proOrderId
                const directSql =
                    "SELECT proOrderId FROM orderadditionalitems WHERE proOrderId = ? LIMIT 1";
                db.collectionofficer.query(directSql, [orderId], (dErr, dRows) => {
                    if (!dErr && dRows && dRows.length > 0) {
                        return res(orderId);
                    }

                    // 2. Resolve processOrderId from processorders table (by id or parent orderId)
                    const poSql = `
                        SELECT id 
                        FROM processorders 
                        WHERE id = ? OR orderId = ? 
                        ORDER BY (id = ?) DESC, sheduleDate ASC, id ASC 
                        LIMIT 1
                    `;
                    db.collectionofficer.query(
                        poSql,
                        [orderId, orderId, orderId],
                        (poErr, poRows) => {
                            if (poErr || !poRows || poRows.length === 0) {
                                return res(orderId);
                            }
                            res(poRows[0].id);
                        },
                    );
                });
            });
        };

        resolveTargetProcessOrderId()
            .then((resolvedProOrderId) => {
                const sql = `
              SELECT
                oai.id,
                oai.proOrderId,
                oai.qty,
                oai.unit,
                COALESCE(oai.price, mi.discountedPrice, mi.normalPrice, 0) AS price,
                COALESCE(oai.normalPrice, mi.normalPrice, 0) AS normalPrice,
                oai.discount,
                mi.displayName,
                cv.image,
                oai.productId,
                mi.varietyId,
                cv.id as cropVarietyId,
                cv.cropGroupId,
                mi.normalPrice AS marketNormalPrice,
                mi.discountedPrice AS marketDiscountedPrice
              FROM orderadditionalitems oai
              JOIN marketplaceitems mi ON oai.productId = mi.id
              LEFT JOIN plant_care.cropvariety cv ON mi.varietyId = cv.id
              WHERE oai.proOrderId = ? 
                 OR oai.proOrderId IN (SELECT id FROM processorders WHERE id = ? OR orderId = ?)
              ORDER BY oai.id
            `;

                db.collectionofficer.query(
                    sql,
                    [resolvedProOrderId, orderId, orderId],
                    (err2, results) => {
                        if (err2) {
                            return reject(new Error("Database error: " + err2.message));
                        }
                        resolve(results || []);
                    },
                );
            })
            .catch(reject);
    });
};

/**
 * Fetch additional items specifically for OrderConfirmedOrderCancelScreen
 * Directly fetches stored price, normalPrice, discount, qty, and unit from orderadditionalitems.
 */
exports.getOrderCancelAdditionalItemsDao = async (orderId, processOrderId = null) => {
    return new Promise((resolve, reject) => {
        if (!orderId && !processOrderId) {
            return reject(new Error("Invalid orderId"));
        }

        const resolveTargetProcessOrderId = () => {
            return new Promise((res) => {
                if (processOrderId) {
                    return res(processOrderId);
                }

                const directSql =
                    "SELECT proOrderId FROM orderadditionalitems WHERE proOrderId = ? LIMIT 1";
                db.collectionofficer.query(directSql, [orderId], (dErr, dRows) => {
                    if (!dErr && dRows && dRows.length > 0) {
                        return res(orderId);
                    }

                    const poSql = `
                        SELECT id 
                        FROM processorders 
                        WHERE id = ? OR orderId = ? 
                        ORDER BY (id = ?) DESC, sheduleDate ASC, id ASC 
                        LIMIT 1
                    `;
                    db.collectionofficer.query(
                        poSql,
                        [orderId, orderId, orderId],
                        (poErr, poRows) => {
                            if (poErr || !poRows || poRows.length === 0) {
                                return res(orderId);
                            }
                            res(poRows[0].id);
                        },
                    );
                });
            });
        };

        resolveTargetProcessOrderId()
            .then((resolvedProOrderId) => {
                const sql = `
              SELECT
                oai.id,
                oai.proOrderId,
                oai.productId,
                oai.qty,
                oai.unit,
                oai.price,
                oai.normalPrice,
                oai.discount,
                mi.displayName,
                cv.image
              FROM orderadditionalitems oai
              LEFT JOIN marketplaceitems mi ON oai.productId = mi.id
              LEFT JOIN plant_care.cropvariety cv ON mi.varietyId = cv.id
              WHERE oai.proOrderId = ? 
                 OR oai.proOrderId IN (SELECT id FROM processorders WHERE id = ? OR orderId = ?)
              ORDER BY oai.id ASC
            `;

                db.collectionofficer.query(
                    sql,
                    [resolvedProOrderId, orderId, orderId],
                    (err2, results) => {
                        if (err2) {
                            return reject(new Error("Database error: " + err2.message));
                        }
                        resolve(results || []);
                    },
                );
            })
            .catch(reject);
    });
};

/**
 * Fetch a single coupon by its code
 */
exports.getCouponDetailsDao = (code) => {
    return new Promise((resolve, reject) => {
        const sql = `
            SELECT 
                id, code, category, applicatedTo, type, percentage, status, checkLimit, priceLimit, fixDiscount, startDate, endDate, allowCount, usedCount
            FROM coupon
            WHERE code = ?
            LIMIT 1
        `;
        db.collectionofficer.query(sql, [code], (err, results) => {
            if (err) return reject(err);
            resolve(results && results.length > 0 ? results[0] : null);
        });
    });
};

/**
 * Check whether a user has already used a specific coupon in any order
 */
exports.hasUserUsedCouponDao = (userId, couponId) => {
    return new Promise((resolve, reject) => {
        if (!userId || !couponId) return resolve(false);
        const sql = `
            SELECT 1
            FROM processorders po
            INNER JOIN orders o ON po.orderId = o.id
            WHERE o.userId = ?
              AND po.couponId = ?
              AND po.isCoupon = 1
            LIMIT 1
        `;
        db.collectionofficer.query(sql, [userId, couponId], (err, results) => {
            if (err) return reject(err);
            resolve(Boolean(results && results.length > 0));
        });
    });
};

/**
 * Lock and fetch a coupon row by ID or code within a transaction
 */
exports.getCouponForUpdateWithTransactionDao = (connection, { couponId, couponCode }) => {
    return new Promise((resolve, reject) => {
        let whereClause = "";
        const params = [];
        if (couponId) {
            whereClause = "id = ?";
            params.push(Number(couponId));
        } else if (couponCode) {
            whereClause = "code = ?";
            params.push(String(couponCode).trim());
        } else {
            return resolve(null);
        }

        const sql = `
            SELECT
                id, code, category, applicatedTo, type, percentage, status, checkLimit, priceLimit, fixDiscount, startDate, endDate, allowCount, usedCount
            FROM coupon
            WHERE ${whereClause}
            LIMIT 1
            FOR UPDATE
        `;
        connection.query(sql, params, (err, results) => {
            if (err) return reject(err);
            resolve(results && results.length > 0 ? results[0] : null);
        });
    });
};

/**
 * Check inside a transaction whether a user has already used a specific coupon
 */
exports.hasUserUsedCouponWithTransactionDao = (connection, userId, couponId) => {
    return new Promise((resolve, reject) => {
        if (!userId || !couponId) return resolve(false);
        const sql = `
            SELECT 1
            FROM processorders po
            INNER JOIN orders o ON po.orderId = o.id
            WHERE o.userId = ?
              AND po.couponId = ?
              AND po.isCoupon = 1
            LIMIT 1
        `;
        connection.query(sql, [userId, couponId], (err, results) => {
            if (err) return reject(err);
            resolve(Boolean(results && results.length > 0));
        });
    });
};

/**
 * Atomically increment coupon.usedCount by 1 within a transaction
 */
exports.incrementCouponUsedCountWithTransactionDao = (connection, couponId) => {
    return new Promise((resolve, reject) => {
        const sql = `
            UPDATE coupon
            SET usedCount = COALESCE(usedCount, 0) + 1
            WHERE id = ?
              AND LOWER(category) IN ('vouchers', 'giveaway')
              AND COALESCE(usedCount, 0) < (
                  CASE
                      WHEN LOWER(category) = 'giveaway' AND COALESCE(allowCount, 0) <= 0 THEN 1
                      ELSE COALESCE(allowCount, 0)
                  END
              )
        `;
        connection.query(sql, [couponId], (err, result) => {
            if (err) return reject(err);
            resolve({ affectedRows: result?.affectedRows || 0 });
        });
    });
};

/**
 * Fetch available giveaway vouchers (category = 'Giveaway', unused and unsent)
 */
exports.getAvailableGiveawayVouchersDao = () => {
    return new Promise((resolve, reject) => {
        const sql = `
            SELECT
                id, category, applicatedTo, code, type, percentage, status,
                checkLimit, priceLimit, fixDiscount, startDate, endDate,
                allowCount, usedCount, isSended
            FROM coupon
            WHERE LOWER(category) IN ('giveaway', 'giveaway voucher')
              AND COALESCE(usedCount, 0) = 0
              AND COALESCE(isSended, 0) = 0
        `;
        db.collectionofficer.query(sql, [], (err, results) => {
            if (err) return reject(err);
            resolve(results || []);
        });
    });
};

/**
 * Mark a giveaway voucher as sent (isSended = 1) after email delivery succeeds
 */
exports.markGiveawayVoucherSentDao = (couponId) => {
    return new Promise((resolve, reject) => {
        const sql = `
            UPDATE coupon
            SET isSended = 1
            WHERE id = ?
              AND COALESCE(isSended, 0) = 0
        `;
        db.collectionofficer.query(sql, [couponId], (err, result) => {
            if (err) return reject(err);
            resolve({ affectedRows: result?.affectedRows || 0 });
        });
    });
};

/**
 * Fetch all available/enabled coupons from database
 */
exports.getAvailableCouponsDao = (userId = null) => {
    return new Promise((resolve, reject) => {
        const params = [];
        let userFilterClause = "";
        if (userId) {
            userFilterClause = `
              AND NOT EXISTS (
                SELECT 1
                FROM processorders po
                INNER JOIN orders o ON po.orderId = o.id
                WHERE o.userId = ?
                  AND po.couponId = coupon.id
                  AND po.isCoupon = 1
              )
            `;
            params.push(userId);
        }

        const sql = `
    SELECT 
        id, code, category, applicatedTo, type, percentage, status, checkLimit, priceLimit,
        fixDiscount, startDate, endDate, allowCount, usedCount, createdAt
    FROM coupon
    WHERE (LOWER(status) = 'enabled' OR LOWER(status) = 'active')
      AND (startDate IS NULL OR DATE(startDate) <= CURDATE())
      AND (endDate IS NULL OR DATE(endDate) >= CURDATE())
      ${userFilterClause}
    ORDER BY id DESC
`;
        db.collectionofficer.query(sql, params, (err, results) => {
            if (err) return reject(err);
            resolve(results || []);
        });
    });
};

/**
 * Compute user cart total (packages + items)
 */
exports.getUserCartTotalDao = (userId, cartId) => {
    return new Promise((resolve) => {
        const sql = `
            SELECT 
                (
                    SELECT COUNT(*)
                    FROM cartpackage cp
                    JOIN cart c ON cp.cartId = c.id
                    WHERE ${cartId ? "c.id = ?" : "c.userId = ?"}
                      AND cp.qty > 0
                ) AS packageCount,
                (
                    SELECT COALESCE(SUM(COALESCE(mp.packageFee, 0) * cp.qty), 0)
                    FROM cartpackage cp
                    JOIN marketplacepackages mp ON cp.packageId = mp.id
                    JOIN cart c ON cp.cartId = c.id
                    WHERE ${cartId ? "c.id = ?" : "c.userId = ?"}
                ) AS packageTotal,
                (
                    SELECT COALESCE(SUM(
                        CASE 
                            WHEN cai.unit = 'g' THEN 
                                (CASE WHEN mpi.discountedPrice IS NOT NULL AND mpi.discountedPrice > 0 AND mpi.discountedPrice < mpi.normalPrice THEN mpi.discountedPrice ELSE mpi.normalPrice END) * (cai.qty / 1000)
                            ELSE 
                                (CASE WHEN mpi.discountedPrice IS NOT NULL AND mpi.discountedPrice > 0 AND mpi.discountedPrice < mpi.normalPrice THEN mpi.discountedPrice ELSE mpi.normalPrice END) * cai.qty
                        END
                    ), 0)
                    FROM cartadditionalitems cai
                    JOIN marketplaceitems mpi ON cai.productId = mpi.id
                    JOIN cart c ON cai.cartId = c.id
                    WHERE ${cartId ? "c.id = ?" : "c.userId = ?"}
                ) AS itemTotal
        `;
        const param = cartId || userId;
        db.collectionofficer.query(sql, [param, param, param], (err, rows) => {
            if (err || !rows || rows.length === 0) {
                return resolve({ price: 0, packageTotal: 0, itemTotal: 0, packageCount: 0 });
            }
            const packageCount = parseInt(rows[0].packageCount, 10) || 0;
            const packageTotal = parseFloat(rows[0].packageTotal) || 0;
            const itemTotal = parseFloat(rows[0].itemTotal) || 0;
            resolve({
                price: packageTotal + itemTotal,
                packageTotal,
                itemTotal,
                packageCount,
            });
        });
    });
};

/**
 * Fetch invoice data for an order matching web format
 */
const formatBillingInfo = (info) => {
    if (!info) return {};
    const rawCode = String(info.phoneCode1 || "94").replace(/^\++/, "");
    const cleanPhone = String(info.phone1 || "")
        .trim()
        .replace(/^\++/, "");
    const formattedPhone = cleanPhone
        ? cleanPhone.startsWith(rawCode)
            ? `+${cleanPhone}`
            : `+${rawCode} ${cleanPhone.startsWith("0") ? cleanPhone.slice(1) : cleanPhone}`
        : "N/A";
    return {
        title: info.title || "",
        fullName: info.fullName || "",
        phone: formattedPhone,
        email: info.email || "N/A",
        buildingType: info.buildingType || "House",
        houseNo: info.houseNo || "N/A",
        street: info.street || "N/A",
        city: info.city || "N/A",
        buildingNo: info.buildingNo || "N/A",
        apartmentName: info.buildingName || "N/A",
        flatNo: info.flatNo || "N/A",
        floorNo: info.floorNo || "N/A",
    };
};

const getDeliveryChargeDao = (
    isPickup,
    hasDeliveryItems,
    city,
    isFreeDelivery = false,
    fallbackCharge = 0,
) => {
    return new Promise((resolve) => {
        if (isFreeDelivery || isPickup || !hasDeliveryItems) {
            return resolve("0.00");
        }
        if (fallbackCharge && parseFloat(fallbackCharge) > 0) {
            return resolve(parseFloat(fallbackCharge).toFixed(2));
        }
        if (!city || city === "N/A") {
            return resolve("50.00");
        }
        const deliveryChargeQuery = `SELECT charge FROM deliverycharge WHERE LOWER(city) LIKE LOWER(?)`;
        db.collectionofficer.query(
            deliveryChargeQuery,
            [`%${city}%`],
            (err, chargeResult) => {
                if (err || !chargeResult || chargeResult.length === 0) {
                    return resolve("50.00");
                }
                const charge = parseFloat(chargeResult[0].charge || 50.0).toFixed(2);
                resolve(charge);
            },
        );
    });
};

const getPickupInfoDao = (isPickup, centerId) => {
    return new Promise((resolve) => {
        console.log("[getPickupInfoDao] input:", { isPickup, centerId });
        if (!isPickup || !centerId) return resolve(null);

        const sql = `SELECT * FROM distributedcenter WHERE id = ? LIMIT 1`;
        db.collectionofficer.query(sql, [centerId], (err, rows) => {
            if (err) {
                console.error("❌ [getPickupInfoDao] query error:", err.message);
                return resolve(null);
            }
            if (!rows || rows.length === 0) {
                console.warn(
                    ` ⚠️ [getPickupInfoDao] No distributedcenter row for id=${centerId}`,
                );
                return resolve(null);
            }
            const r = rows[0];

            resolve({
                centerId: String(r.id),
                centerName: r.centerName || r.name || null,
                contact01: r.contact01 || r.phone || r.phone1 || null,
                address: {
                    street: r.street || "",
                    city: r.city || "",
                    district: r.district || "",
                    province: r.province || "",
                    country: r.country || "Sri Lanka",
                    zipCode: r.zipCode || r.zipcode || "",
                },
            });
        });
    });
};

const getPackageDetailsForProcessedItemsDao = (processedFamilyPackItems) => {
    return new Promise((resolve, reject) => {
        const packageDetailsMap = {};
        if (
            !Array.isArray(processedFamilyPackItems) ||
            processedFamilyPackItems.length === 0
        ) {
            return resolve(packageDetailsMap);
        }
        const uniquePackageIds = [
            ...new Set(processedFamilyPackItems.map((item) => item.packageId)),
        ];
        const packageDetailsQuery = `
            SELECT pd.packageId, pt.id AS productTypeId, pt.typeName, pd.qty
            FROM packagedetails pd
            JOIN producttypes pt ON pd.productTypeId = pt.id
            WHERE pd.packageId = ?
        `;
        const promises = uniquePackageIds.map((packageId) => {
            return new Promise((res, rej) => {
                db.collectionofficer.query(
                    packageDetailsQuery,
                    [packageId],
                    (err, details) => {
                        if (err) return rej(err);
                        processedFamilyPackItems.forEach((item) => {
                            if (item.packageId === packageId) {
                                packageDetailsMap[item.originalId] = details || [];
                            }
                        });
                        res();
                    },
                );
            });
        });
        Promise.all(promises)
            .then(() => resolve(packageDetailsMap))
            .catch(reject);
    });
};

exports.getInvoiceByOrderIdDao = (
    orderIdOrProcessOrderId,
    userId,
    options = {},
) => {
    return new Promise((resolve, reject) => {
        if (!orderIdOrProcessOrderId || !userId) {
            return reject(new Error("Invalid orderId or userId"));
        }

        const optProcessOrderId = options?.processOrderId
            ? String(options.processOrderId).trim()
            : null;
        const optInvNo = options?.invNo ? String(options.invNo).trim() : null;
        const idParam = String(orderIdOrProcessOrderId).trim();
        const isInvNoParam = idParam.toUpperCase().startsWith("INV-") ? 1 : 0;

        const invoiceQuery = `
            SELECT 
                o.id AS actualOrderId,
                o.ordType AS ordType,
                o.validityPeriod AS validityPeriod,
                o.sheduleType AS scheduleType,
                o.isPackage AS isPackage,
                o.centerId,
                o.delivaryMethod AS deliveryMethod,
                COALESCE(po.discount, 0) AS orderDiscount,
                o.createdAt AS invoiceDate,
                po.sheduleDate AS scheduledDate,
                o.buildingType,
                po.fullTotal AS fullTotal,
                po.isCoupon AS isCoupon,
                po.couponValue AS couponValue,
                po.couponType AS couponType,
                po.deliveryCharge AS deliveryCharge,
                po.id AS processOrderId,
                po.invNo AS invoiceNumber,
                po.paymentMethod AS paymentMethod,
                po.amount AS processOrderAmount,
                po.isPaid,
                po.creditPaid,
                po.moneyPaid,
                po.qrCode
            FROM processorders po
            INNER JOIN orders o ON po.orderId = o.id
            WHERE (
                (? IS NOT NULL AND po.id = ?)
                OR (? IS NOT NULL AND po.invNo = ?)
                OR (? = 1 AND po.invNo = ?)
                OR po.id = ?
                OR o.id = ?
            ) AND o.userId = ?
            ORDER BY 
                (? IS NOT NULL AND po.id = ?) DESC,
                (? IS NOT NULL AND po.invNo = ?) DESC,
                (? = 1 AND po.invNo = ?) DESC,
                (po.id = ?) DESC,
                (po.invNo = ?) DESC,
                po.id ASC
            LIMIT 1
        `;

        db.collectionofficer.query(
            invoiceQuery,
            [
                optProcessOrderId,
                optProcessOrderId,
                optInvNo,
                optInvNo,
                isInvNoParam,
                idParam,
                idParam,
                idParam,
                userId,
                // ORDER BY params:
                optProcessOrderId,
                optProcessOrderId,
                optInvNo,
                optInvNo,
                isInvNoParam,
                idParam,
                idParam,
                idParam,
            ],
            (err, invoiceResult) => {
                if (err) return reject(err);
                if (!invoiceResult || invoiceResult.length === 0) return resolve(null);

                const invoice = invoiceResult[0];
                const actualOrderId = invoice.actualOrderId;
                const processOrderId = invoice.processOrderId;

                const familyPackItemsQuery = `
                SELECT 
                    op.id,
                    mp.id AS packageId,
                    mp.displayName AS name,
                    mp.productPrice,
                    mp.packingFee,
                    mp.serviceFee,
                    mp.packageFee AS packageFee,
                    mp.quarterlyPrice AS quarterlyPrice,
                    mp.halfYearPrice AS halfYearPrice,
                    mp.annualPrice AS annualPrice,
                    mp.packageFee AS unitPrice ,
                    (mp.productPrice + mp.packingFee + mp.serviceFee) AS Price,
                    op.qty AS quantity,
                    ((mp.productPrice + mp.packingFee + mp.serviceFee) * op.qty) AS amount
                FROM orderpackage op
                JOIN marketplacepackages mp ON op.packageId = mp.id
                WHERE op.orderId = ?
            `;

                const additionalItemsQuery = `
                SELECT
                    oai.id,
                    mi.displayName AS name,
                    oai.unit,
                    COALESCE(mi.normalPrice, mi.normalprice, 0) AS unitPrice,
                    oai.qty AS quantity,
                    COALESCE(oai.normalPrice, oai.normalprice, 0) AS amount,
                    oai.discount AS itemDiscount,
                    COALESCE(oai.price, oai.normalPrice, oai.normalprice, 0) AS finalPrice,
                    cv.image AS image
                FROM orderadditionalitems oai
                JOIN marketplaceitems mi ON oai.productId = mi.id
                LEFT JOIN plant_care.cropvariety cv ON mi.varietyId = cv.id
                WHERE oai.proOrderId = ?
                ORDER BY oai.id ASC
            `;

                const billingQuery = `
                SELECT 
                    o.title,
                    o.fullName,
                    o.phonecode1 AS phoneCode1,
                    o.phone1,
                    o.buildingType,
                    mu.email,
                    COALESCE(oh.houseNo, oa.houseNo, 'N/A') AS houseNo,
                    COALESCE(oh.streetName, oa.streetName, 'N/A') AS street,
                    COALESCE(oh.city, oa.city, 'N/A') AS city,
                    oa.buildingNo,
                    oa.buildingName,
                    oa.unitNo AS flatNo,
                    oa.floorNo
                FROM orders o
                LEFT JOIN marketplaceusers mu ON o.userId = mu.id
                LEFT JOIN orderhouse oh ON o.id = oh.orderId
                LEFT JOIN orderapartment oa ON o.id = oa.orderId
                WHERE o.id = ?
                LIMIT 1
            `;

                Promise.all([
                    new Promise((res, rej) => {
                        db.collectionofficer.query(
                            familyPackItemsQuery,
                            [processOrderId],
                            (e, r) => (e ? rej(e) : res(r || [])),
                        );
                    }),
                    new Promise((res, rej) => {
                        db.collectionofficer.query(
                            additionalItemsQuery,
                            [processOrderId],
                            (e, r) => (e ? rej(e) : res(r || [])),
                        );
                    }),
                    new Promise((res, rej) => {
                        db.collectionofficer.query(billingQuery, [actualOrderId], (e, r) =>
                            e ? rej(e) : res(r?.[0] || {}),
                        );
                    }),
                ])
                    .then(async ([familyPackItems, additionalItems, billingInfo]) => {
                        const isPickup =
                            (invoice.deliveryMethod || "").toUpperCase() === "PICKUP";
                        const isSubscription =
                            resolveSubscriptionType(
                                invoice.scheduleType,
                                invoice.validityPeriod,
                                invoice.ordType,
                            ) === "Package";
                        const isFreeDeliveryCoupon =
                            invoice.isCoupon &&
                            (invoice.couponType === "Free Delivery" ||
                                invoice.couponType === "Free Delivary");
                        const hasDeliveryItems =
                            (Array.isArray(familyPackItems) && familyPackItems.length > 0) ||
                            (Array.isArray(additionalItems) && additionalItems.length > 0);

                        const deliveryFee = isSubscription
                            ? "0.00"
                            : await getDeliveryChargeDao(
                                isPickup,
                                hasDeliveryItems,
                                billingInfo.city,
                                isFreeDeliveryCoupon,
                                invoice.deliveryCharge,
                            );

                        const pickupInfo = await getPickupInfoDao(
                            isPickup,
                            invoice.centerId,
                        );

                        const processedFamilyPackItems = [];
                        if (Array.isArray(familyPackItems)) {
                            familyPackItems.forEach((item) => {
                                const qty = parseInt(item.quantity) || 1;
                                const resolvedUnitPrice = resolveSubscriptionPackagePrice(item, {
                                    validityPeriod: invoice.validityPeriod,
                                    ordType: invoice.ordType,
                                    scheduleType: invoice.scheduleType,
                                });
                                const unitPrice =
                                    resolvedUnitPrice != null
                                        ? resolvedUnitPrice
                                        : parseFloat(item.unitPrice) || 0;
                                for (let i = 0; i < qty; i++) {
                                    processedFamilyPackItems.push({
                                        id: `${item.id}_${i + 1}`,
                                        originalId: item.id,
                                        packageId: item.packageId,
                                        name: item.name || "Family Pack",
                                        unitPrice: unitPrice,
                                        quantity: 1,
                                        amount: unitPrice,
                                    });
                                }
                            });
                        }

                        const packageDetailsMap =
                            await getPackageDetailsForProcessedItemsDao(
                                processedFamilyPackItems,
                            );

                        const familyPackTotal = processedFamilyPackItems
                            .reduce((sum, i) => sum + parseFloat(i.amount || 0), 0)
                            .toFixed(2);
                        const additionalItemsTotal = additionalItems
                            .reduce(
                                (sum, i) => sum + parseFloat(i.finalPrice || i.amount || 0),
                                0,
                            )
                            .toFixed(2);
                        const orderDiscount = parseFloat(
                            invoice.orderDiscount || 0,
                        ).toFixed(2);
                        const couponDiscount =
                            invoice.isCoupon && invoice.couponValue
                                ? parseFloat(invoice.couponValue || 0).toFixed(2)
                                : "0.00";

                        const calculatedGrandTotal = (
                            parseFloat(additionalItemsTotal) +
                            parseFloat(familyPackTotal) +
                            parseFloat(deliveryFee || 0) -
                            parseFloat(orderDiscount) -
                            parseFloat(couponDiscount)
                        ).toFixed(2);

                        // Use fullTotal directly from orders table if available, fallback to calculatedGrandTotal
                        const orderFullTotal =
                            invoice.fullTotal !== null &&
                                invoice.fullTotal !== undefined &&
                                !isNaN(parseFloat(invoice.fullTotal))
                                ? parseFloat(invoice.fullTotal).toFixed(2)
                                : calculatedGrandTotal;

                        let formattedDeliveryMethod = invoice.deliveryMethod || "N/A";
                        if (formattedDeliveryMethod.toUpperCase() === "PICKUP")
                            formattedDeliveryMethod = "Instore Pickup";
                        else if (
                            formattedDeliveryMethod.toUpperCase() === "DELIVERY" ||
                            formattedDeliveryMethod.toLowerCase() === "home"
                        )
                            formattedDeliveryMethod = "Home Delivery";

                        const invoiceData = {
                            invoiceNumber:
                                invoice.invoiceNumber ||
                                `INV-${new Date(invoice.invoiceDate).getFullYear()}-${String(processOrderId).padStart(3, "0")}`,
                            invoiceDate: invoice.invoiceDate || "N/A",
                            scheduledDate: invoice.scheduledDate || "N/A",
                            deliveryMethod: formattedDeliveryMethod,
                            paymentMethod: invoice.paymentMethod || "N/A",
                            isPaid: invoice.isPaid,
                            creditPaid: invoice.creditPaid,
                            moneyPaid: invoice.moneyPaid,
                            qrCode: invoice.qrCode || null,
                            amountDue: `Rs. ${parseFloat(invoice.fullTotal || 0).toFixed(2)}`,
                            isFreeDeliveryCoupon: !!isFreeDeliveryCoupon,
                            isSubscription: isSubscription,
                            ordType: invoice.ordType || "Regular",
                            familyPackItems: processedFamilyPackItems.map((item) => ({
                                id: item.id,
                                name: item.name,
                                unitPrice: `Rs. ${parseFloat(item.unitPrice).toFixed(2)}`,
                                quantity: String(item.quantity).padStart(2, "0"),
                                amount: `Rs. ${parseFloat(item.amount).toFixed(2)}`,
                                packageDetails: packageDetailsMap[item.originalId] || [],
                            })),
                            additionalItems: Array.isArray(additionalItems)
                                ? additionalItems.map((item) => ({
                                    id: item.id,
                                    name: item.name || "Unknown",
                                    unit: item.unit || "kg",
                                    unitPrice: `Rs. ${parseFloat(item.unitPrice || 0).toFixed(2)}`,
                                    quantity: String(item.quantity || 0).padStart(2, "0"),
                                    amount: `Rs. ${parseFloat(item.finalPrice || item.amount || 0).toFixed(2)}`,
                                    image: item.image || null,
                                }))
                                : [],
                            familyPackTotal: `Rs. ${familyPackTotal}`,
                            additionalItemsTotal: `Rs. ${additionalItemsTotal}`,
                            deliveryFee: `Rs. ${deliveryFee || "0.00"}`,
                            discount: `Rs. ${orderDiscount}`,
                            couponDiscount: `Rs. ${couponDiscount}`,
                            fullTotal: `Rs. ${orderFullTotal}`,
                            grandTotal: `Rs. ${orderFullTotal}`,
                            billingInfo: formatBillingInfo(billingInfo),
                            pickupInfo: pickupInfo,
                        };

                        resolve({ status: true, invoice: invoiceData });
                    })
                    .catch(reject);
            },
        );
    });
};

exports.recalculateAndPersistCreditLimitDao = async (userId) => {
    let connection;
    try {
        connection = await db.collectionofficer.promise().getConnection();

        const BONUS_PER_TIER = 250;
        const TIER_THRESHOLD = 25000;

        const [userRows] = await connection.query(
            `SELECT creditLimit, creditLimitBonusTier FROM marketplaceusers WHERE id = ?`,
            [userId],
        );
        if (!userRows.length) {
            throw new Error(`User ${userId} not found`);
        }
        const currentCreditLimit = parseFloat(userRows[0].creditLimit || 0);
        const currentTierValue = parseFloat(userRows[0].creditLimitBonusTier || 0);
        const currentTierCount = Math.floor(currentTierValue / TIER_THRESHOLD);

        // CHANGED: use processorders.amount (not orders.fullTotal)
        const [rows] = await connection.query(
            `SELECT COALESCE(SUM(p.amount), 0) AS deliveredTotal
             FROM processorders p
             INNER JOIN orders o ON o.id = p.orderId
             WHERE o.userId = ?
               AND p.status IN ('Delivered', 'Picked up')`,
            [userId],
        );
        const deliveredTotal = parseFloat(rows[0]?.deliveredTotal || 0);

        const earnedTierCount = Math.floor(deliveredTotal / TIER_THRESHOLD);

        const finalTierCount = Math.max(currentTierCount, earnedTierCount);
        const newTiersCrossed = finalTierCount - currentTierCount;

        const finalCreditLimit =
            newTiersCrossed > 0
                ? currentCreditLimit + newTiersCrossed * BONUS_PER_TIER
                : currentCreditLimit;

        const finalTierValue = finalTierCount * TIER_THRESHOLD;

        if (newTiersCrossed > 0) {
            await connection.query(
                `UPDATE marketplaceusers SET creditLimit = ?, creditLimitBonusTier = ? WHERE id = ?`,
                [finalCreditLimit, finalTierValue, userId],
            );
        }

        return {
            deliveredTotal,
            creditLimit: finalCreditLimit,
            creditLimitBonusTier: finalTierValue,
        };
    } catch (err) {
        console.error("❌ Error in recalculateAndPersistCreditLimitDao:", err);
        throw err;
    } finally {
        if (connection) connection.release();
    }
};

exports.getDeliveredOrdersTotal = async (userId) => {
    try {
        const { deliveredTotal, creditLimit } =
            await exports.recalculateAndPersistCreditLimitDao(userId);

        return {
            deliveredTotal,
            creditBalance: creditLimit,
            creditLimit,
        };
    } catch (err) {
        console.error("❌ Error in getDeliveredOrdersTotal:", err);
        throw err;
    }
};

/**
 * Marks processorders record as paid via PayHere webhook or direct card settlement.
 * Accepts invNo, orderId, or processorders.id as identifier.
 * Note: transactionId is intentionally omitted and never written to the DB.
 */
exports.markOrderPaidDao = async (identifier, arg1 = null, arg2 = null) => {
    // Resolve amount whether called as (id, amount) or (id, ignoredPaymentId, amount)
    let amount = null;
    if (arg2 !== null && arg2 !== undefined && !isNaN(arg2)) {
        amount = parseFloat(arg2);
    } else if (arg1 !== null && arg1 !== undefined && !isNaN(arg1) && typeof arg1 !== "string") {
        amount = parseFloat(arg1);
    }

    let connection;
    try {
        connection = await db.collectionofficer.promise().getConnection();
        const [result] = await connection.query(
            `UPDATE processorders po
             LEFT JOIN orders o ON po.orderId = o.id
             SET po.isPaid = 1, 
                 po.paymentMethod = 'Card', 
                 po.moneyPaid = CASE WHEN po.moneyPaid > 0 THEN po.moneyPaid ELSE COALESCE(?, po.fullTotal, po.amount) END,
                 po.amount = CASE WHEN po.amount > 0 THEN po.amount ELSE COALESCE(?, po.fullTotal, po.amount) END,
                 po.isConfirmed = CASE 
                     WHEN COALESCE(o.isPackage, 0) = 0 THEN 1
                     WHEN COALESCE(o.isPackage, 0) = 1 AND COALESCE(o.isFinalizeImdt, 0) = 0 THEN 0
                     WHEN COALESCE(o.isPackage, 0) = 1 AND COALESCE(o.isFinalizeImdt, 0) = 1 THEN 1
                     ELSE po.isConfirmed 
                 END
             WHERE po.invNo = ? OR po.orderId = ? OR po.id = ?`,
            [
                amount,
                amount,
                identifier,
                identifier,
                identifier,
            ],
        );
        return result.affectedRows > 0;
    } catch (err) {
        console.error("❌ Error in markOrderPaidDao:", err);
        throw err;
    } finally {
        if (connection) connection.release();
    }
};

/**
 * Fetch orders for the schedule dates.
 *  - Ala carte (o.isPackage = 0)                        -> sheduleDate      (today + 2)
 *  - Package + imdt (o.isPackage = 1, isFinalizeImdt=1) -> packageDate      (today + 3)
 */
async function getOrdersForSheduleDate(
    sheduleDate,
    userId = null,
    packageDate = null,
) {
    const promiseDb = db.collectionofficer.promise();
    const alaCarteDate = sheduleDate;
    const pkgDate = packageDate || sheduleDate;

    let userCondition = "";
    const params = [alaCarteDate, pkgDate];
    if (userId) {
        userCondition = "AND o.userId = ? AND COALESCE(po.isFinalized, 0) = 0";
        params.push(userId);
    }

    const [rows] = await promiseDb.query(
        `
        SELECT
            o.id AS orderId,
            o.userId,
            o.fullName,
            o.isPackage,
            o.isFinalizeImdt,
            po.total,
            o.createdAt,
            po.id AS processOrderId,
            po.invNo,
            DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') AS sheduleDate,
            po.status,
            po.isFinalized,
            po.isConfirmed,
            CASE
                WHEN o.isPackage = 0 THEN 'ala carte'
                ELSE 'package + imdt'
            END AS orderType
        FROM collection_officer.processorders po
        JOIN collection_officer.orders o ON o.id = po.orderId
        WHERE po.status = 'Ordered'
            AND COALESCE(po.isConfirmed, 0) = 0
            AND (
                (o.isPackage = 0
                    AND DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') = ?)
                OR
                (o.isPackage = 1 AND o.isFinalizeImdt = 1
                    AND DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') = ?)
            )
            ${userCondition}
        ORDER BY po.sheduleDate ASC, po.id ASC
        `,
        params,
    );

    const resolvedOrderDate =
        rows.length > 0 && rows[0].createdAt
            ? new Date(rows[0].createdAt).toISOString().slice(0, 10)
            : new Date(new Date(alaCarteDate).getTime() - 2 * 86400000)
                .toISOString()
                .slice(0, 10);

    return {
        sheduleDate: alaCarteDate,
        packageDate: pkgDate,
        orderDate: resolvedOrderDate,
        count: rows.length,
        orders: rows,
    };
}

exports.getOrdersForSheduleDate = getOrdersForSheduleDate;

/**
 * Fetch earliest upcoming unfinalized and unconfirmed scheduled date for a user's ordered process order.
 */
async function getLatestScheduleDateForUser(userId) {
    const promiseDb = db.collectionofficer.promise();
    // 1. Earliest upcoming unfinalized & unconfirmed order created BEFORE today (needs review)
    let [orderRows] = await promiseDb.query(
        `SELECT DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') AS sheduleDate
         FROM collection_officer.processorders po
         JOIN collection_officer.orders o ON o.id = po.orderId
         WHERE o.userId = ? 
           AND po.status = 'Ordered'
           AND (o.isPackage = 0 OR (o.isPackage = 1 AND o.isFinalizeImdt = 1))
           AND COALESCE(po.isConfirmed, 0) = 0
           AND COALESCE(po.isFinalized, 0) = 0
           AND (DATE(po.sheduleDate) >= CURDATE() OR DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') >= CURDATE())
           AND (DATE(o.createdAt) < CURDATE() OR DATE_FORMAT(o.createdAt, '%Y-%m-%d') < CURDATE())
         ORDER BY DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') ASC, po.id ASC
         LIMIT 1`,
        [userId],
    );

    // 2. Fallback: any upcoming unconfirmed order created before today
    if (!orderRows || orderRows.length === 0) {
        [orderRows] = await promiseDb.query(
            `SELECT DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') AS sheduleDate
             FROM collection_officer.processorders po
             JOIN collection_officer.orders o ON o.id = po.orderId
             WHERE o.userId = ? 
               AND po.status = 'Ordered'
               AND (o.isPackage = 0 OR (o.isPackage = 1 AND o.isFinalizeImdt = 1))
               AND COALESCE(po.isConfirmed, 0) = 0
               AND (DATE(o.createdAt) < CURDATE() OR DATE_FORMAT(o.createdAt, '%Y-%m-%d') < CURDATE())
             ORDER BY DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') ASC, po.id ASC
             LIMIT 1`,
            [userId],
        );
    }

    if (orderRows && orderRows.length > 0 && orderRows[0].sheduleDate) {
        return orderRows[0].sheduleDate;
    }
    return null;
}

exports.getOrdersForSheduleDate = getOrdersForSheduleDate;
exports.getLatestScheduleDateForUser = getLatestScheduleDateForUser;

/**
 * Updates processorders for orders paid via Payment Reminder:
 *  - isPaid = 1
 *  - amount = fulltotal (card pay amount + credit, or passed amount)
 *  - moneyPaid = card pay amount
 *  - paymentMethod = 'Card'
 *  - isConfirmed = 1 (when orders.isPackage = 0 OR (orders.isPackage = 1 AND orders.isFinalizeImdt = 0) OR orders.isFinalizeImdt = 1)
 */
exports.payReminderOrderDao = async ({
    orderId,
    processOrderId,
    amount,
    moneyPaid,
    userId = null,
}) => {
    const promiseDb = db.collectionofficer.promise();
    const searchId = processOrderId || orderId;

    if (!searchId) {
        throw new Error("orderId or processOrderId is required");
    }

    let userClause = "";
    const queryParams = [searchId, searchId, searchId];
    if (userId) {
        userClause = " AND (o.userId = ? OR ? IS NULL)";
        queryParams.push(userId, userId);
    }
    queryParams.push(searchId);

    const [rows] = await promiseDb.query(
        `SELECT po.id AS processOrderId, po.invNo, po.orderId, po.fullTotal, po.amount, 
                po.moneyPaid, po.creditPaid, po.isPaid, po.isConfirmed, 
                o.isPackage, o.isFinalizeImdt, o.userId
         FROM collection_officer.processorders po
         INNER JOIN collection_officer.orders o ON po.orderId = o.id
         WHERE (po.id = ? OR po.orderId = ? OR o.id = ?)
           ${userClause}
         ORDER BY (po.id = ?) DESC
         LIMIT 1`,
        queryParams,
    );

    if (!rows || rows.length === 0) {
        throw new Error("Order not found.");
    }

    const order = rows[0];
    const realProcessOrderId = order.processOrderId;

    const orderFullTotal = parseFloat(order.fullTotal) || 0;
    const existingCreditPaid = parseFloat(order.creditPaid) || 0;

    // Card pay amount (money paid via gateway)
    const cardPaidAmount = moneyPaid != null
        ? parseFloat(moneyPaid)
        : (amount != null ? parseFloat(amount) : Math.max(0, orderFullTotal - existingCreditPaid));

    // Full total paid amount for this order
    const totalAmount = amount != null
        ? parseFloat(amount)
        : (orderFullTotal > 0 ? orderFullTotal : cardPaidAmount + existingCreditPaid);

    await promiseDb.query(
        `UPDATE collection_officer.processorders po
         JOIN collection_officer.orders o ON po.orderId = o.id
         SET po.isPaid = 1,
             po.paymentMethod = 'Card',
             po.amount = ?,
             po.moneyPaid = ?,
             po.isConfirmed = CASE 
                 WHEN COALESCE(o.isPackage, 0) = 0 THEN 1
                 WHEN COALESCE(o.isPackage, 0) = 1 AND COALESCE(o.isFinalizeImdt, 0) = 0 THEN 0
                 WHEN COALESCE(o.isPackage, 0) = 1 AND COALESCE(o.isFinalizeImdt, 0) = 1 THEN 1
                 ELSE po.isConfirmed 
             END
         WHERE po.id = ?`,
        [totalAmount, cardPaidAmount, realProcessOrderId],
    );

    return {
        success: true,
        message: "Payment reminder order updated successfully.",
        processOrderId: realProcessOrderId,
        invNo: order.invNo,
        orderId: order.orderId,
        userId: order.userId,
    };
};

exports.getRecurringOrderDetailsDao = async (parentOrderId, userId) => {
    if (!parentOrderId || !userId) {
        throw new Error("Invalid parentOrderId or userId");
    }

    const promiseDb = db.collectionofficer.promise();

    // 1. Subscription header (ownership is enforced with o.userId)
    const [headRows] = await promiseDb.query(
        `SELECT
            o.id AS parentOrderId,
            o.ordType AS ordType,
            o.isPackage AS isPackage,
            o.sheduleType AS scheduleType,
            o.validityPeriod AS validityPeriod,
            o.selectedDays AS selectedDays,
            o.sheduleTime AS scheduleTime,
            o.delivaryMethod AS delivaryMethod,
            os.grpStatus AS grpStatus,
            os.lastSheduleDate AS lastSheduleDate,
            os.allocatedAmount AS allocatedAmount,
            os.usedallocated AS usedallocated,
            os.remainOrdCount AS remainOrdCount
         FROM orders o
         LEFT JOIN ordersubcriptions os ON os.orderId = o.id
         WHERE o.id = ? AND o.userId = ?
         LIMIT 1`,
        [parentOrderId, userId],
    );

    if (!headRows || headRows.length === 0) {
        throw new Error("Order not found or unauthorized");
    }

    const head = headRows[0];
    const subscriptionType = resolveSubscriptionType(
        head.scheduleType,
        head.validityPeriod,
        head.ordType,
    );
    if (subscriptionType === "One Time") {
        throw new Error("This is not a recurring or package subscription order");
    }

    // 2. All invoices of this subscription + 3. package info from marketplacepackages
    const [[invoiceRows], [packageRows]] = await Promise.all([
        promiseDb.query(
            `SELECT
                po.id AS orderId,
                po.invNo AS invoiceNo,
                po.status AS processStatus,
                po.sheduleDate AS scheduleDate,
                COALESCE(po.fullTotal, po.total, 0) AS fullTotal,
                o.createdAt AS createdAt
             FROM processorders po
             JOIN orders o ON o.id = po.orderId
             WHERE o.id = ? AND o.userId = ?
             ORDER BY po.sheduleDate DESC, po.id DESC`,
            [parentOrderId, userId],
        ),
        subscriptionType === "Package" || Number(head.isPackage) === 1
            ? promiseDb.query(
                `SELECT
                    mp.id AS packageId,
                    mp.displayName AS packageName,
                    mp.packageFee AS packageFee,
                    mp.quarterlyPrice AS quarterlyPrice,
                    mp.halfYearPrice AS halfYearPrice,
                    mp.annualPrice AS annualPrice
                 FROM processorders po
                 JOIN orderpackage op ON op.orderId = po.id
                 JOIN marketplacepackages mp ON mp.id = op.packageId
                 WHERE po.orderId = ?
                 ORDER BY po.id ASC, op.id ASC
                 LIMIT 1`,
                [parentOrderId],
            )
            : Promise.resolve([[]]),
    ]);

    const pkg = packageRows && packageRows[0] ? packageRows[0] : null;
    const resolvedPackagePrice = pkg
        ? resolveSubscriptionPackagePrice(pkg, {
            validityPeriod: head.validityPeriod,
            ordType: head.ordType,
            scheduleType: head.scheduleType,
        })
        : null;

    return {
        parentOrderId: String(head.parentOrderId),
        ordType: head.ordType || "Regular",
        scheduleType: head.scheduleType || null,
        subscriptionType, // "Recurring" | "Package"
        groupStatus: head.grpStatus || "Active",
        validityPeriod: head.validityPeriod ? parseInt(head.validityPeriod, 10) : null,
        plan: buildPlanLabel(subscriptionType, head.validityPeriod),
        selectedDays: parseSelectedDays(head.selectedDays),
        scheduleTime: head.scheduleTime || null,
        deliveryMethod: head.delivaryMethod || null,
        ordersUntil: head.lastSheduleDate || null,
        remainOrdCount:
            head.remainOrdCount != null ? parseInt(head.remainOrdCount, 10) : null,
        allocatedAmount:
            head.allocatedAmount != null ? parseFloat(head.allocatedAmount) : null,
        usedAllocated:
            head.usedallocated != null ? parseFloat(head.usedallocated) : null,
        packageId: pkg && pkg.packageId != null ? Number(pkg.packageId) : null,
        packageName: pkg ? pkg.packageName : null,
        packagePrice: resolvedPackagePrice,
        orders: (invoiceRows || []).map((r) => ({
            orderId: String(r.orderId),
            invoiceNo: r.invoiceNo ? String(r.invoiceNo) : "N/A",
            processStatus: r.processStatus || "Pending",
            scheduleDate: r.scheduleDate || "N/A",
            fullTotal: `Rs. ${parseFloat(r.fullTotal || 0).toFixed(2)}`,
            createdAt: r.createdAt || "N/A",
        })),
    };
};
