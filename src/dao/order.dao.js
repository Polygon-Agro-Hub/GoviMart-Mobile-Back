const db = require("../startup/database");
const { isTestUserId } = require("../services/test-account.service.js");

const { generateAndUploadQRCode } = require("../utils/qrCode.util");

const round2 = (n) => Number((Number(n) || 0).toFixed(2));

const isSubscriptionOrdType = (ordType) =>
    ["subscription", "subcription"].includes(
        String(ordType || "").trim().toLowerCase(),
    );

const queryWithTx = (connection, sql, params = []) =>
    new Promise((resolve, reject) => {
        connection.query(sql, params, (err, results) => {
            if (err) return reject(err);
            resolve(results || []);
        });
    });

const parseScheduleDatesJson = (rawDates) => {
    if (!rawDates) return [];
    if (Array.isArray(rawDates)) return rawDates;
    try {
        const parsed = JSON.parse(rawDates);
        return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
        return [];
    }
};

exports.queryWithTx = queryWithTx;

const parseDateOnlyValue = (raw) => {
    if (!raw) return null;
    if (raw instanceof Date) {
        return Number.isNaN(raw.getTime()) ? null : new Date(raw.getTime());
    }
    const m = String(raw).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) {
        return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    }
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
};

const formatDateYmd = (raw) => {
    const d = parseDateOnlyValue(raw);
    if (!d) return null;
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
};

/**
 * Compute normalPrice, payable price, and discount for an additional item row
 * using live marketplaceitems pricing and safe unit conversions.
 */
const calculateAdditionalItemPricing = (qty, rawOrderUnit, marketItem = {}) => {
    const numericQty = parseFloat(qty) || 0;
    const orderUnit = String(rawOrderUnit || marketItem.unitType || "kg")
        .trim()
        .toLowerCase();
    const productUnit = String(marketItem.unitType || "kg")
        .trim()
        .toLowerCase();

    let qtyMultiplier = numericQty;
    if (orderUnit === "g") {
        qtyMultiplier = numericQty / 1000;
    } else if (orderUnit === "kg") {
        qtyMultiplier = numericQty;
    } else if (productUnit === "g" && !orderUnit) {
        qtyMultiplier = numericQty / 1000;
    }

    const normalPerUnit = parseFloat(marketItem.normalPrice) || 0;
    const rawDiscounted = marketItem.discountedPrice;
    const hasDiscounted =
        rawDiscounted !== null &&
        rawDiscounted !== undefined &&
        rawDiscounted !== "" &&
        !Number.isNaN(Number(rawDiscounted)) &&
        parseFloat(rawDiscounted) > 0;
    const discountColumn = parseFloat(marketItem.discount) || 0;
    const discountedPerUnit = hasDiscounted
        ? parseFloat(rawDiscounted)
        : discountColumn > 0
          ? Math.max(0, normalPerUnit - discountColumn)
          : normalPerUnit;

    const effectivePerUnit =
        normalPerUnit > 0
            ? discountedPerUnit < normalPerUnit
                ? discountedPerUnit
                : normalPerUnit
            : discountedPerUnit;

    const normalPrice = round2(normalPerUnit * qtyMultiplier);
    const price = round2(effectivePerUnit * qtyMultiplier);
    const discount = round2(Math.max(0, normalPrice - price));

    return {
        normalPrice,
        price,
        discount,
        unit: rawOrderUnit || marketItem.unitType || "kg",
    };
};

/**
 * Resolve creditPaid / moneyPaid / amount / paymentMethod for a new subscription
 * processorders row based on packPrice and prior subscription processorders rows.
 */
const resolveSubscriptionPaymentAllocation = ({
    packPrice,
    priorOrders = [],
    explicitCreditPaid = null,
    explicitMoneyPaid = null,
}) => {
    const amount = round2(packPrice);

    if (
        explicitCreditPaid !== null &&
        explicitCreditPaid !== undefined &&
        explicitMoneyPaid !== null &&
        explicitMoneyPaid !== undefined
    ) {
        const creditPaid = round2(
            Math.min(amount, Math.max(0, parseFloat(explicitCreditPaid) || 0)),
        );
        const moneyPaid = round2(Math.max(0, amount - creditPaid));
        return {
            amount,
            creditPaid,
            moneyPaid,
            isPaid: 1,
            paymentMethod: "Card",
        };
    }

    // Check whether all prior subscription rows were 100% credit-funded
    const validPrior = (priorOrders || []).filter(Boolean);
    const hasPrior = validPrior.length > 0;
    const isAllCreditSubscription =
        hasPrior &&
        validPrior.every((po) => {
            const c = parseFloat(po.creditPaid) || 0;
            const m = parseFloat(po.moneyPaid) || 0;
            return c >= amount - 0.01 && m <= 0.01;
        });

    const creditPaid = isAllCreditSubscription ? amount : 0;
    const moneyPaid = isAllCreditSubscription ? 0 : amount;

    return {
        amount,
        creditPaid,
        moneyPaid,
        isPaid: 1,
        paymentMethod: "Card",
    };
};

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
    const isAddon =
        String(pkg.useOfPack || "").trim().toLowerCase() === "add-on";

    if (subscriptionType === "Package" && !isAddon) {
        let tierPrice = null;
        if (vp === 12 || vp === 13) tierPrice = pkg.quarterlyPrice;
        else if (vp === 26) tierPrice = pkg.halfYearPrice;
        else if (vp === 52) tierPrice = pkg.annualPrice;
        else tierPrice = pkg.packageFee;

        const parsed =
            tierPrice != null && tierPrice !== "" ? parseFloat(tierPrice) : NaN;
        if (!Number.isNaN(parsed) && parsed > 0) {
            return parsed;
        }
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
const SUBSCRIPTION_CANCEL_FEE = 2000;
const SUBSCRIPTION_CANCELLED_STATUS = "Cancelled";
const SUBSCRIPTION_CANCEL_TRANSACTION_NOTE =
    "The total amount for the returned, paused and cancelled orders.";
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

// Retrieve orderpauseddates rows ordered chronologically
const fetchPausedDateRows = async (queryable, orderId) => {
    const [rows] = await queryable.query(
        `SELECT id, orderId, DATE_FORMAT(pauseDate, '%Y-%m-%d') AS pauseDate
         FROM orderpauseddates
         WHERE orderId = ?
         ORDER BY pauseDate ASC, id ASC`,
        [orderId],
    );
    return rows || [];
};

// Find the next unpaused scheduled delivery date following any paused period (or today + leadDays when unpaused)
const computeNextOrderAfterPause = ({
    allDates = [],
    pausedDates = [],
    today,
    leadDays = PAUSE_MIN_LEAD_DAYS,
}) => {
    if (!Array.isArray(allDates) || allDates.length === 0) return null;
    const pausedSet = new Set(pausedDates);
    const sortedPaused = Array.from(pausedSet).sort();
    const maxPausedDate = sortedPaused.length ? sortedPaused[sortedPaused.length - 1] : null;
    if (maxPausedDate) {
        return (
            allDates.find(
                (d) => d >= today && d > maxPausedDate && !pausedSet.has(d),
            ) || null
        );
    }
    const cutoff = addDaysToDateStr(today, leadDays);
    return allDates.find((d) => d > cutoff && !pausedSet.has(d)) || null;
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
        `SELECT o.id AS orderId, os.grpStatus AS grpStatus, os.allSheduleDates AS allSheduleDates, os.lastSheduleDate AS lastSheduleDate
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

    const pausedRows = await fetchPausedDateRows(promiseDb, orderId);

    const status = sub.grpStatus || "Active";
    const canPause = String(status).toLowerCase() === "active";

    const parsedAllDates = parseScheduleDates(sub.allSheduleDates);
    const lastDate = toColomboDateStr(sub.lastSheduleDate);
    const allDates = lastDate
        ? parsedAllDates.filter((d) => d <= lastDate)
        : parsedAllDates;
    const today = toColomboDateStr(new Date());
    const pausedDateList = pausedRows.map((r) => r.pauseDate);
    const eligible = canPause
        ? computePausableDates({
            allDates,
            pausedDates: pausedDateList,
            today,
        })
        : [];

    return {
        orderId: String(sub.orderId),
        status,
        canPause,
        validUntil: allDates.length ? allDates[allDates.length - 1] : lastDate,
        maxPause: PAUSE_MAX_DATES,
        dates: eligible.slice(0, PAUSE_MAX_DATES),
        nextOrderDate: eligible[PAUSE_MAX_DATES] || null, // the order after the pausable ones
    };
};

/**
 * Retrieve orderpauseddates records and next upcoming order / confirmation dates for a recurring order.
 */
exports.getPausedDatesDao = async (orderId, userId) => {
    if (!orderId || !userId) throw httpError(400, "Invalid orderId or userId");

    const promiseDb = db.collectionofficer.promise();

    const [rows] = await promiseDb.query(
        `SELECT o.id AS orderId, os.grpStatus AS grpStatus, os.allSheduleDates AS allSheduleDates, os.lastSheduleDate AS lastSheduleDate
         FROM orders o
         LEFT JOIN ordersubcriptions os ON os.orderId = o.id
         WHERE o.id = ? AND o.userId = ?
         LIMIT 1`,
        [orderId, userId],
    );
    if (!rows || rows.length === 0) {
        throw httpError(404, "Order not found or unauthorized");
    }
    const sub = rows[0];

    const pausedRows = await fetchPausedDateRows(promiseDb, orderId);
    const pausedDates = pausedRows.map((r) => r.pauseDate).filter(Boolean);
    const allDates = parseScheduleDates(sub.allSheduleDates);
    const today = toColomboDateStr(new Date());
    const nextOrderDate = computeNextOrderAfterPause({
        allDates,
        pausedDates,
        today,
    });
    const confirmDate = nextOrderDate
        ? addDaysToDateStr(nextOrderDate, -PAUSE_MIN_LEAD_DAYS)
        : null;

    return {
        orderId: String(sub.orderId),
        groupStatus: sub.grpStatus || "Active",
        validUntil: allDates.length
            ? allDates[allDates.length - 1]
            : toColomboDateStr(sub.lastSheduleDate),
        pausedDates,
        records: pausedRows.map((r) => ({
            id: r.id,
            orderId: String(r.orderId ?? sub.orderId),
            pauseDate: r.pauseDate,
        })),
        nextOrderDate,
        confirmDate,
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

        const pausedRows = await fetchPausedDateRows(connection, id);

        const allowed = computePausableDates({
            allDates: parseScheduleDates(sub.allSheduleDates),
            pausedDates: pausedRows.map((r) => r.pauseDate),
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

        const insertOrder = async (assignCoMCenId) => {
            const isTestOrder = (await isTestUserId(userId)) ? 1 : 0;
            const sql = `
                INSERT INTO orders (
                    userId, orderApp, ordType, delivaryMethod, centerId, buildingType,
                    title, fullName, phonecode1, phone1, phonecode2, phone2,
                    sheduleType, validityPeriod, selectedDays, sheduleTime,
                    isPackage, isFinalizeImdt, latitude, longitude, assignCoMCenId,
                    isTestOrder
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                isTestOrder,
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
 * Resolve DB-driven pricing, packages, additional items, and subscription update details
 * for an existing order inside an active transaction.
 */
const resolveOrderTypeAndPricingWithTransaction = async (
    connection,
    processOrderData,
) => {
    const {
        orderId,
        sourceProcessOrderId = null,
        previousProcessOrderId = null,
        deliveryCharge = null,
        paymentMethod = null,
        isPaid = null,
        amount = null,
        creditPaid = null,
        moneyPaid = null,
        progressSubscription = false,
        additionalItems = null,
    } = processOrderData;

    const orderRows = await queryWithTx(
        connection,
        `SELECT id, userId, ordType, isPackage, delivaryMethod, isFinalizeImdt
         FROM orders
         WHERE id = ?
         LIMIT 1`,
        [orderId],
    );
    if (!orderRows || orderRows.length === 0) {
        throw new Error(`Order ${orderId} not found`);
    }
    const orderRow = orderRows[0];

    const priorPoRows = await queryWithTx(
        connection,
        `SELECT id, creditPaid, moneyPaid, amount, isPaid, paymentMethod,
                deliveryCharge, curDlvrCharge, isCoupon, couponType, sheduleDate
         FROM processorders
         WHERE orderId = ?
         ORDER BY id DESC`,
        [orderId],
    );

    const requestedSourcePoId = sourceProcessOrderId || previousProcessOrderId;
    const sourcePo =
        (requestedSourcePoId &&
            priorPoRows.find(
                (po) => Number(po.id) === Number(requestedSourcePoId),
            )) ||
        priorPoRows[0] ||
        null;
    const effectiveSourcePoId = requestedSourcePoId || sourcePo?.id || null;

    const isSub = isSubscriptionOrdType(orderRow.ordType);

    if (isSub) {
        // Subscription order: lock ordersubcriptions and use allPackPrice (fallback packPrice) + subscription allocation
        const subRows = await queryWithTx(
            connection,
            `SELECT id, orderId, packPrice, allPackPrice, allocatedAmount, usedallocated,
                    ordCount, remainOrdCount, grpStatus, allSheduleDates
             FROM ordersubcriptions
             WHERE orderId = ?
             LIMIT 1
             FOR UPDATE`,
            [orderId],
        );
        if (!subRows || subRows.length === 0) {
            throw new Error(`Subscription record not found for order ${orderId}`);
        }
        const subRow = subRows[0];
        const packPrice = round2(parseFloat(subRow.allPackPrice ?? subRow.packPrice) || 0);
        const alloc = resolveSubscriptionPaymentAllocation({
            packPrice,
            priorOrders: priorPoRows,
            explicitCreditPaid: creditPaid,
            explicitMoneyPaid: moneyPaid,
        });

        let packagesToInsert = [];
        if (effectiveSourcePoId) {
            packagesToInsert = await queryWithTx(
                connection,
                `SELECT op.packageId, op.qty
                 FROM orderpackage op
                 WHERE op.orderId = ?
                 ORDER BY op.id ASC`,
                [effectiveSourcePoId],
            );
        }
        if (packagesToInsert.length === 0) {
            packagesToInsert = await queryWithTx(
                connection,
                `SELECT op.packageId, op.qty
                 FROM orderpackage op
                 INNER JOIN processorders po ON op.orderId = po.id
                 WHERE po.orderId = ?
                 ORDER BY po.id ASC, op.id ASC
                 LIMIT 1`,
                [orderId],
            );
        }

        return {
            orderRow,
            isSubscriptionOrder: true,
            paymentMethod: alloc.paymentMethod,
            isPaid: alloc.isPaid,
            amount: alloc.amount,
            creditPaid: alloc.creditPaid,
            moneyPaid: alloc.moneyPaid,
            total: packPrice,
            fullTotal: packPrice,
            discount: 0,
            deliveryCharge: 0,
            packagesToInsert: packagesToInsert.map((p) => ({
                packageId: p.packageId,
                qty: parseInt(p.qty, 10) || 1,
            })),
            itemsToInsert: [],
            shouldUpdateSubscription: Boolean(progressSubscription),
        };
    }

    // Regular order: branch on orders.isPackage (1 = package + additional items, 0 = a-la-carte)
    const isPkg = Number(orderRow.isPackage) === 1;
    const isPickup =
        String(orderRow.delivaryMethod || "").trim().toUpperCase() === "PICKUP";

    let resolvedDeliveryCharge = 0;
    if (deliveryCharge !== null && deliveryCharge !== undefined) {
        resolvedDeliveryCharge = round2(parseFloat(deliveryCharge) || 0);
    } else if (!isPickup) {
        const subMatch = processOrderData?.sheduleDate
            ? await checkConfirmedSubscriptionOnDateDao(
                  orderRow.userId,
                  processOrderData.sheduleDate,
                  connection,
              )
            : null;
        if (subMatch?.hasConfirmedSubscription) {
            resolvedDeliveryCharge = 0;
        } else {
            const dcRows = await queryWithTx(
                connection,
                `SELECT d.charge
                 FROM deliverycharge d
                 WHERE LOWER(d.city) = LOWER(COALESCE(
                     (SELECT oh.city FROM orderhouse oh WHERE oh.orderId = ? LIMIT 1),
                     (SELECT oa.city FROM orderapartment oa WHERE oa.orderId = ? LIMIT 1)
                 ))
                 LIMIT 1`,
                [orderId, orderId],
            );
            if (dcRows && dcRows.length > 0 && dcRows[0]?.charge != null) {
                resolvedDeliveryCharge = round2(parseFloat(dcRows[0].charge) || 0);
            } else if (sourcePo) {
                resolvedDeliveryCharge = round2(parseFloat(sourcePo.deliveryCharge) || 0);
            }
        }
    }

    let packagePrice = 0;
    let packagesToInsert = [];
    if (isPkg) {
        let pkgRows = [];
        if (effectiveSourcePoId) {
            pkgRows = await queryWithTx(
                connection,
                `SELECT op.packageId, op.qty, COALESCE(mp.packageFee, 0) AS packageFee
                 FROM orderpackage op
                 INNER JOIN marketplacepackages mp ON op.packageId = mp.id
                 WHERE op.orderId = ?
                 ORDER BY op.id ASC`,
                [effectiveSourcePoId],
            );
        }
        if (pkgRows.length === 0) {
            pkgRows = await queryWithTx(
                connection,
                `SELECT op.packageId, op.qty, COALESCE(mp.packageFee, 0) AS packageFee
                 FROM orderpackage op
                 INNER JOIN processorders po ON op.orderId = po.id
                 INNER JOIN marketplacepackages mp ON op.packageId = mp.id
                 WHERE po.orderId = ?
                 ORDER BY po.id ASC, op.id ASC`,
                [orderId],
            );
        }

        packagesToInsert = pkgRows.map((p) => {
            const qty = parseInt(p.qty, 10) || 1;
            packagePrice = round2(packagePrice + (parseFloat(p.packageFee) || 0) * qty);
            return {
                packageId: p.packageId,
                qty,
            };
        });
    }

    // Additional items: never query orderpackage when isPackage = 0
    let rawAdditionalItems = [];
    if (effectiveSourcePoId) {
        rawAdditionalItems = await queryWithTx(
            connection,
            `SELECT oai.productId, oai.qty, oai.unit,
                    mi.normalPrice, mi.discountedPrice, mi.discount, mi.unitType
             FROM orderadditionalitems oai
             INNER JOIN marketplaceitems mi ON oai.productId = mi.id
             WHERE oai.proOrderId = ?
             ORDER BY oai.id ASC`,
            [effectiveSourcePoId],
        );
    } else if (Array.isArray(additionalItems) && additionalItems.length > 0) {
        for (const item of additionalItems) {
            const miRows = await queryWithTx(
                connection,
                `SELECT id AS productId, normalPrice, discountedPrice, discount, unitType
                 FROM marketplaceitems
                 WHERE id = ?
                 LIMIT 1`,
                [item.productId],
            );
            if (!miRows || miRows.length === 0) {
                throw new Error(`Product ${item.productId} not found`);
            }
            rawAdditionalItems.push({
                productId: item.productId,
                qty: item.qty,
                unit: item.unit || miRows[0].unitType || "kg",
                ...miRows[0],
            });
        }
    }

    let normalAdditionalItemsTotal = 0;
    let discountedAdditionalItemsTotal = 0;
    const itemsToInsert = rawAdditionalItems.map((item) => {
        const line = calculateAdditionalItemPricing(item.qty, item.unit, item);
        normalAdditionalItemsTotal = round2(
            normalAdditionalItemsTotal + line.normalPrice,
        );
        discountedAdditionalItemsTotal = round2(
            discountedAdditionalItemsTotal + line.price,
        );
        return {
            productId: item.productId,
            qty: item.qty,
            unit: line.unit,
            precomputedPricing: line,
        };
    });

    const computedTotal = round2(
        packagePrice + normalAdditionalItemsTotal + resolvedDeliveryCharge,
    );
    const computedFullTotal = round2(
        packagePrice + discountedAdditionalItemsTotal + resolvedDeliveryCharge,
    );
    const computedDiscount = round2(
        Math.max(0, computedTotal - computedFullTotal),
    );

    return {
        orderRow,
        isSubscriptionOrder: false,
        paymentMethod: paymentMethod || sourcePo?.paymentMethod || "Cash",
        isPaid: isPaid !== null && isPaid !== undefined ? Number(isPaid) : 0,
        amount: amount !== null && amount !== undefined ? parseFloat(amount) : 0,
        creditPaid:
            creditPaid !== null && creditPaid !== undefined
                ? parseFloat(creditPaid)
                : 0,
        moneyPaid:
            moneyPaid !== null && moneyPaid !== undefined
                ? parseFloat(moneyPaid)
                : 0,
        total: computedTotal,
        fullTotal: computedFullTotal,
        discount: computedDiscount,
        deliveryCharge: resolvedDeliveryCharge,
        packagesToInsert,
        itemsToInsert,
        shouldUpdateSubscription: Boolean(progressSubscription),
    };
};

/**
 * Insert processorders row (invoice number via stored procedure) within a transaction.
 * Supports both explicit checkout payloads (order.ep.js) and DB-driven order-type pricing/items.
 */
exports.createProcessOrderWithTransactionDao = (
    connection,
    processOrderData,
) => {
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

    return (async () => {
        const shouldResolveFromDb = Boolean(
            processOrderData.sourceProcessOrderId ||
                processOrderData.previousProcessOrderId ||
                processOrderData.resolveFromOrder ||
                (processOrderData.total == null && processOrderData.fullTotal == null),
        );

        let resolved = null;
        if (shouldResolveFromDb) {
            resolved = await resolveOrderTypeAndPricingWithTransaction(
                connection,
                processOrderData,
            );
        }

        const effectiveData = resolved
            ? {
                  ...processOrderData,
                  paymentMethod: resolved.paymentMethod,
                  isPaid: resolved.isPaid,
                  amount: resolved.amount,
                  creditPaid: resolved.creditPaid,
                  moneyPaid: resolved.moneyPaid,
                  total: resolved.total,
                  fullTotal: resolved.fullTotal,
                  discount: resolved.discount,
                  deliveryCharge: resolved.deliveryCharge,
              }
            : processOrderData;

        const {
            orderId,
            paymentMethod,
            isPaid,
            amount,
            creditPaid,
            moneyPaid,
            status,
            sheduleDate,
            isConfirmed = 0,
            isCoupon = 0,
            couponId = null,
            couponType = null,
            couponValue = 0.0,
            total = null,
            fullTotal = null,
            discount = null,
            deliveryCharge = null,
            skipQrCode = false,
        } = effectiveData;

        const insertWithRetry = async () => {
            const invNo = await generateInvoiceNumberOnPool();
            const qrCodeUrl = skipQrCode ? null : await generateAndUploadQRCode(invNo);

            const formattedMethod = formatMethod(paymentMethod);
            const normalized = formattedMethod ? formattedMethod.toLowerCase() : "";

            const rawCreditPaid = parseFloat(creditPaid) || 0;
            const rawMoneyPaid = parseFloat(moneyPaid) || 0;
            const rawAmount = parseFloat(amount) || 0;

            let finalMethod = formattedMethod;
            let finalIsPaid = 0;
            let finalAmount = 0;
            let finalMoneyPaid = 0;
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
                    finalIsPaid = 0;
                    finalAmount = 0.0;
                    finalCreditPaid = rawCreditPaid;
                    finalMoneyPaid = 0.0;
                }
            } else {
                finalMethod = "Cash";
                finalIsPaid = 0;
                finalAmount = 0;
                finalMoneyPaid = 0;
            }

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
                Number(isConfirmed) === 1 ? 1 : 0,
                isCoupon ? 1 : 0,
                isCoupon && couponId ? Number(couponId) : null,
                isCoupon ? normalizeCouponType(couponType) : null,
                parseFloat(couponValue) || 0,
                total !== null ? parseFloat(total) : null,
                fullTotal !== null ? parseFloat(fullTotal) : null,
                discount !== null ? parseFloat(discount) : null,
                deliveryCharge !== null ? parseFloat(deliveryCharge) : null,
            ];

            try {
                const insertResult = await queryWithTx(connection, sql, values);
                return { insertId: insertResult.insertId, invNo, qrCodeUrl };
            } catch (err3) {
                if (err3.code === "ER_DUP_ENTRY" && err3.message?.includes("invNo")) {
                    return insertWithRetry();
                }
                throw err3;
            }
        };

        const inserted = await insertWithRetry();

        if (resolved) {
            for (const pkg of resolved.packagesToInsert) {
                await exports.saveOrderPackageWithTransactionDao(
                    connection,
                    inserted.insertId,
                    pkg,
                );
            }
            for (const item of resolved.itemsToInsert) {
                await exports.saveOrderAdditionalItemWithTransactionDao(
                    connection,
                    orderId,
                    item,
                    inserted.insertId,
                );
            }
            if (resolved.shouldUpdateSubscription) {
                if (resolved.isSubscriptionOrder) {
                    await queryWithTx(
                        connection,
                        `UPDATE ordersubcriptions
                         SET
                             usedallocated = GREATEST(
                                 0,
                                 COALESCE(usedallocated, 0) - COALESCE(allPackPrice, packPrice, 0)
                             ),
                             remainOrdCount = GREATEST(
                                 0,
                                 COALESCE(remainOrdCount, 0) - 1
                             )
                         WHERE orderId = ?`,
                        [orderId],
                    );
                } else {
                    await queryWithTx(
                        connection,
                        `UPDATE ordersubcriptions
                         SET
                             usedallocated = CASE
                                 WHEN usedallocated IS NOT NULL THEN GREATEST(
                                     0,
                                     usedallocated - COALESCE(allPackPrice, packPrice, 0)
                                 )
                                 ELSE usedallocated
                             END,
                             remainOrdCount = GREATEST(
                                 0,
                                 COALESCE(remainOrdCount, 0) - 1
                             )
                         WHERE orderId = ?`,
                        [orderId],
                    );
                }
            }
        }

        return inserted;
    })();
};

/**
 * Ensure an existing process order has a generated QR code saved in processorders.qrCode
 * within the caller's active transaction (before commit).
 */
exports.ensureProcessOrderQrCodeWithTransaction = async (
    connection,
    processOrderRecord,
) => {
    const poId = processOrderRecord?.processOrderId || processOrderRecord?.id;
    const invNo = processOrderRecord?.invNo;
    const existingQr = processOrderRecord?.qrCode
        ? String(processOrderRecord.qrCode).trim()
        : "";

    if (existingQr) {
        return existingQr;
    }
    if (!poId || !invNo) {
        return null;
    }

    const qrCodeUrl = await generateAndUploadQRCode(invNo, { throwOnError: true });
    await queryWithTx(
        connection,
        "UPDATE processorders SET qrCode = ? WHERE id = ?",
        [qrCodeUrl, poId],
    );
    return qrCodeUrl;
};

/**
 * Progress a recurring / subscription schedule when its current process order transitions
 * isConfirmed from 0 -> 1. Creates the next processorders record (with skipQrCode: true),
 * copies package / additional items, and decrements ordersubcriptions counts once.
 */
exports.progressRecurringSubscriptionOnConfirmWithTransaction = async (
    connection,
    matchedOrder,
) => {
    const actualOrderId = matchedOrder?.actualOrderId || matchedOrder?.orderId;
    const currentProcessOrderId =
        matchedOrder?.processOrderId || matchedOrder?.id;
    if (!actualOrderId || !currentProcessOrderId) {
        return { progressed: false, reason: "missing_order_ids" };
    }

    // 1. Retrieve current confirming order's scheduleDate
    let currentScheduleRaw =
        matchedOrder?.sheduleDate ?? matchedOrder?.scheduleDate ?? null;
    if (!currentScheduleRaw) {
        const poSchedRows = await queryWithTx(
            connection,
            `SELECT sheduleDate
             FROM processorders
             WHERE id = ?
             LIMIT 1`,
            [currentProcessOrderId],
        );
        currentScheduleRaw = poSchedRows?.[0]?.sheduleDate || null;
    }
    const currentScheduleYmd = formatDateYmd(currentScheduleRaw);

    const subRows = await queryWithTx(
        connection,
        `SELECT id, orderId, lastSheduleDate, allSheduleDates, allocatedAmount,
                usedallocated, packPrice, ordCount, remainOrdCount, grpStatus
         FROM ordersubcriptions
         WHERE orderId = ?
         LIMIT 1
         FOR UPDATE`,
        [actualOrderId],
    );

    if (!subRows || subRows.length === 0) {
        return { progressed: false, reason: "no_subscription_row" };
    }

    const sub = subRows[0];
    const grpStatusLower = String(sub.grpStatus || "").trim().toLowerCase();
    const remainOrdCount = parseInt(sub.remainOrdCount, 10) || 0;

    if (grpStatusLower !== "active" || remainOrdCount <= 0) {
        return { progressed: false, reason: "inactive_or_completed" };
    }

    // 2. Find current order's scheduleDate in allSheduleDates and select the next date
    const scheduleDates = parseScheduleDatesJson(sub.allSheduleDates);
    const normalizedDates = scheduleDates.map((d) => formatDateYmd(d));
    const currentIndex = currentScheduleYmd
        ? normalizedDates.indexOf(currentScheduleYmd)
        : -1;

    let nextScheduleDate = null;
    if (
        currentIndex >= 0 &&
        currentIndex + 1 < scheduleDates.length &&
        scheduleDates[currentIndex + 1]
    ) {
        nextScheduleDate = parseDateOnlyValue(scheduleDates[currentIndex + 1]);
    } else if (currentIndex === -1 && currentScheduleYmd && normalizedDates.length > 0) {
        const nextAfterCurrent = normalizedDates.find(
            (d) => d && d > currentScheduleYmd,
        );
        if (nextAfterCurrent) {
            nextScheduleDate = parseDateOnlyValue(nextAfterCurrent);
        }
    }

    if (!nextScheduleDate) {
        const baseDate = parseDateOnlyValue(currentScheduleRaw) || new Date();
        baseDate.setDate(baseDate.getDate() + 7);
        nextScheduleDate = baseDate;
    }

    const nextDateYmd = formatDateYmd(nextScheduleDate);

    if (nextDateYmd) {
        const dupRows = await queryWithTx(
            connection,
            `SELECT id
             FROM processorders
             WHERE orderId = ?
               AND id > ?
               AND DATE_FORMAT(sheduleDate, '%Y-%m-%d') = ?
               AND LOWER(TRIM(COALESCE(status, ''))) <> 'cancelled'
             LIMIT 1
             FOR UPDATE`,
            [actualOrderId, currentProcessOrderId, nextDateYmd],
        );
        if (dupRows && dupRows.length > 0) {
            return { progressed: false, reason: "duplicate_next_order_exists" };
        }
    }

    const isSub = isSubscriptionOrdType(matchedOrder.ordType);

    const createdNext = await exports.createProcessOrderWithTransactionDao(
        connection,
        {
            orderId: actualOrderId,
            sourceProcessOrderId: currentProcessOrderId,
            resolveFromOrder: true,
            progressSubscription: true,
            status: "Ordered",
            sheduleDate: nextScheduleDate,
            isConfirmed: 0,
            skipQrCode: true,
            isCoupon: 0,
            couponId: null,
            couponType: null,
            couponValue: 0,
            ...(isSub
                ? {
                      paymentMethod: "Card",
                      isPaid: 1,
                      deliveryCharge: 0,
                  }
                : {
                      paymentMethod: matchedOrder.paymentMethod || "Cash",
                      isPaid: 0,
                      amount: 0,
                      creditPaid: 0,
                      moneyPaid: 0,
                  }),
        },
    );

    return {
        progressed: true,
        nextProcessOrderId: createdNext.insertId,
        nextInvNo: createdNext.invNo,
        nextScheduleDate: nextDateYmd,
    };
};

exports.resolveOrderTypeAndPricingWithTransaction = resolveOrderTypeAndPricingWithTransaction;
exports.calculateAdditionalItemPricing = calculateAdditionalItemPricing;
exports.isSubscriptionOrdType = isSubscriptionOrdType;
exports.resolveSubscriptionPaymentAllocation = resolveSubscriptionPaymentAllocation;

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
            allPackPrice = null,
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
                orderId, lastSheduleDate, allSheduleDates, allocatedAmount, usedallocated, packPrice, allPackPrice, ordCount, remainOrdCount, grpStatus
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
            allPackPrice !== null && allPackPrice !== undefined
                ? parseFloat(allPackPrice)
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
        const { productId, qty, unit, precomputedPricing = null } = itemData;

        const insertItemRow = (calcNormal, calcPrice, calcDiscount, resolvedUnit) => {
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
                    resolvedUnit,
                    calcNormal,
                    calcPrice,
                    calcDiscount,
                ],
                (err2, r) => {
                    if (err2) return reject(err2);
                    resolve(r.insertId);
                },
            );
        };

        if (precomputedPricing) {
            return insertItemRow(
                precomputedPricing.normalPrice,
                precomputedPricing.price,
                precomputedPricing.discount,
                precomputedPricing.unit || unit,
            );
        }

        const priceSql = `SELECT normalPrice, discountedPrice, discount, unitType FROM marketplaceitems WHERE id = ?`;
        connection.query(priceSql, [productId], (err, rows) => {
            if (err) return reject(err);
            if (!rows.length)
                return reject(new Error(`Product ${productId} not found`));

            const line = calculateAdditionalItemPricing(qty, unit, rows[0]);
            insertItemRow(line.normalPrice, line.price, line.discount, line.unit);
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
                po.amount AS processOrderAmount,
                po.deliveryCharge AS deliveryCharge,
                po.curDlvrCharge AS curDlvrCharge,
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
                mp.useOfPack AS useOfPack,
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
                const subParentIds = Array.from(
                    new Set(
                        (orders || [])
                            .filter((o) => {
                                const st = resolveSubscriptionType(
                                    o.scheduleType,
                                    o.validityPeriod,
                                    o.ordType,
                                );
                                return (
                                    st === "Package" ||
                                    (st !== "One Time" && Number(o.isPackage) === 1)
                                );
                            })
                            .map((o) => o.parentOrderId)
                            .filter(Boolean),
                    ),
                );

                const buildNormalizedOrders = (pkgRowsByParentId) => {
                    const normalizedOrders = (orders || []).map((order) => {
                        const subscriptionType = resolveSubscriptionType(
                            order.scheduleType,
                            order.validityPeriod,
                            order.ordType,
                        );
                        const isSubscription = subscriptionType !== "One Time";
                        const rawFullTotal = parseFloat(order.fullTotal || 0) || 0;
                        let resolvedDisplayTotal = rawFullTotal;

                        if (subscriptionType === "One Time") {
                            const hasCurDlvr =
                                order.curDlvrCharge != null &&
                                String(order.curDlvrCharge).trim() !== "";
                            const rawCurDlvr = parseFloat(order.curDlvrCharge || 0);
                            const rawDelivery = parseFloat(order.deliveryCharge || 0) || 0;
                            const rawAmount = parseFloat(order.processOrderAmount || 0);

                            if (hasCurDlvr && Number.isFinite(rawCurDlvr)) {
                                resolvedDisplayTotal = Math.max(
                                    0,
                                    rawFullTotal - rawDelivery + rawCurDlvr,
                                );
                            } else if (Number.isFinite(rawAmount) && rawAmount > 0) {
                                resolvedDisplayTotal = rawAmount;
                            }
                        }

                        const fullTotal = resolvedDisplayTotal.toFixed(2);
                        const resolvedPkgPrice = isSubscription && order.packageId
                            ? resolveSubscriptionPackagePrice(order, {
                                validityPeriod: order.validityPeriod,
                                ordType: order.ordType,
                                scheduleType: order.scheduleType,
                            })
                            : null;

                        let mainPackageId = order.packageId != null ? Number(order.packageId) : null;
                        let mainPackageName = isSubscription ? (order.packageName || null) : null;
                        let mainPackagePrice = resolvedPkgPrice;
                        let addOnCount = 0;
                        let addOnTotalPrice = 0;
                        let perOrderPackageTotal = resolvedPkgPrice;

                        const groupPkgs = pkgRowsByParentId[String(order.parentOrderId)] || [];
                        if (isSubscription && groupPkgs.length > 0) {
                            let foundMain = false;
                            let mainPriceAcc = 0;

                            groupPkgs.forEach((p) => {
                                const qty = parseInt(p.qty, 10) || 1;
                                const unitPrice = resolveSubscriptionPackagePrice(p, {
                                    validityPeriod: order.validityPeriod,
                                    ordType: order.ordType,
                                    scheduleType: order.scheduleType,
                                });
                                const lineTotal = round2((unitPrice != null ? unitPrice : 0) * qty);
                                const isAddon =
                                    String(p.useOfPack || "").trim().toLowerCase() === "add-on";

                                if (isAddon) {
                                    addOnCount += qty;
                                    addOnTotalPrice = round2(addOnTotalPrice + lineTotal);
                                } else {
                                    if (!foundMain) {
                                        foundMain = true;
                                        mainPackageId = p.packageId != null ? Number(p.packageId) : mainPackageId;
                                        mainPackageName = p.packageName || mainPackageName;
                                    }
                                    mainPriceAcc = round2(mainPriceAcc + lineTotal);
                                }
                            });

                            if (foundMain) {
                                mainPackagePrice = mainPriceAcc;
                            }
                            perOrderPackageTotal = round2((mainPackagePrice || 0) + addOnTotalPrice);
                        }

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
                            packageId: mainPackageId,
                            packageName: mainPackageName,
                            packagePrice:
                                mainPackagePrice != null
                                    ? mainPackagePrice.toFixed(2)
                                    : null,
                            perOrderPackageTotal:
                                isSubscription && perOrderPackageTotal != null
                                    ? perOrderPackageTotal.toFixed(2)
                                    : null,
                            addOnCount: isSubscription ? addOnCount : 0,
                            addOnTotalPrice: isSubscription
                                ? addOnTotalPrice.toFixed(2)
                                : "0.00",
                        };
                    });

                    resolve(normalizedOrders);
                };

                if (subParentIds.length === 0) {
                    return buildNormalizedOrders({});
                }

                const subPkgQuery = `
                    SELECT
                        po.orderId AS parentOrderId,
                        op.packageId,
                        COALESCE(op.qty, 1) AS qty,
                        mp.displayName AS packageName,
                        mp.useOfPack AS useOfPack,
                        mp.packageFee AS packageFee,
                        mp.quarterlyPrice AS quarterlyPrice,
                        mp.halfYearPrice AS halfYearPrice,
                        mp.annualPrice AS annualPrice
                    FROM orderpackage op
                    JOIN processorders po ON op.orderId = po.id
                    JOIN marketplacepackages mp ON mp.id = op.packageId
                    WHERE po.id IN (
                        SELECT MIN(p2.id)
                        FROM processorders p2
                        JOIN orderpackage op2 ON op2.orderId = p2.id
                        WHERE p2.orderId IN (?)
                        GROUP BY p2.orderId
                    )
                    ORDER BY CASE WHEN mp.useOfPack = 'Add-on' THEN 1 ELSE 0 END, op.id ASC
                `;

                db.collectionofficer.query(subPkgQuery, [subParentIds], (pkgErr, pkgRows) => {
                    if (pkgErr) {
                        console.warn("⚠️ [getRetailOrderHistoryDao] subPkgQuery error:", pkgErr.message);
                        return buildNormalizedOrders({});
                    }
                    const byParent = {};
                    (pkgRows || []).forEach((row) => {
                        const key = String(row.parentOrderId);
                        if (!byParent[key]) byParent[key] = [];
                        byParent[key].push(row);
                    });
                    buildNormalizedOrders(byParent);
                });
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
        DATE_FORMAT(p.sheduleDate, '%Y-%m-%d') AS sheduleDate,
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
        DATE_FORMAT(DATE_ADD(os.lastSheduleDate, INTERVAL 1 DAY), '%Y-%m-%d') AS subscriptionRefundDate,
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
      LEFT JOIN ordersubcriptions os ON os.orderId = o.id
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

                // Attach hold history + same-day confirmed subscription check, then resolve
                const checkSameDaySubscription = (finalOrder) => {
                    const isSub = isSubscriptionOrdType(finalOrder.ordType);
                    const isDelivery =
                        String(finalOrder.deliveryType || "").toUpperCase() === "DELIVERY";
                    const schedRaw = finalOrder.sheduleDate || finalOrder.scheduleDate;

                    if (isSub || !isDelivery || !schedRaw) {
                        finalOrder.hasSameDaySubscriptionFreeDelivery = false;
                        finalOrder.matchedSubscriptionDate = null;
                        return Promise.resolve(finalOrder);
                    }

                    const subMatchSql = finalOrder.processOrderId
                        ? `
                        SELECT
                            po.id AS subProcessOrderId,
                            o.id AS subOrderId,
                            DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') AS sheduleDate
                        FROM processorders po
                        INNER JOIN orders o ON o.id = po.orderId
                        INNER JOIN processorders cur ON cur.id = ?
                        WHERE o.userId = ?
                          AND LOWER(TRIM(COALESCE(o.ordType, ''))) IN ('subcription', 'subscribtion', 'subscription')
                          AND LOWER(TRIM(COALESCE(po.status, ''))) = 'ordered'
                          AND COALESCE(po.isConfirmed, 0) = 1
                          AND DATE(po.sheduleDate) = DATE(cur.sheduleDate)
                        LIMIT 1
                    `
                        : `
                        SELECT
                            po.id AS subProcessOrderId,
                            o.id AS subOrderId,
                            DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') AS sheduleDate
                        FROM processorders po
                        INNER JOIN orders o ON o.id = po.orderId
                        WHERE o.userId = ?
                          AND LOWER(TRIM(COALESCE(o.ordType, ''))) IN ('subcription', 'subscribtion', 'subscription')
                          AND LOWER(TRIM(COALESCE(po.status, ''))) = 'ordered'
                          AND COALESCE(po.isConfirmed, 0) = 1
                          AND DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') = DATE_FORMAT(?, '%Y-%m-%d')
                        LIMIT 1
                    `;
                    const subMatchParams = finalOrder.processOrderId
                        ? [finalOrder.processOrderId, userId]
                        : [userId, schedRaw];

                    return new Promise((res) => {
                        db.collectionofficer.query(
                            subMatchSql,
                            subMatchParams,
                            (subErr, subRows) => {
                                if (!subErr && subRows && subRows.length > 0) {
                                    finalOrder.hasSameDaySubscriptionFreeDelivery = true;
                                    finalOrder.matchedSubscriptionDate =
                                        subRows[0].sheduleDate || null;
                                } else {
                                    finalOrder.hasSameDaySubscriptionFreeDelivery = false;
                                    finalOrder.matchedSubscriptionDate = null;
                                }
                                res(finalOrder);
                            },
                        );
                    });
                };

                const resolveWithHolds = (finalOrder) => {
                    Promise.all([
                        fetchHoldHistory(finalOrder.driverOrderId),
                        checkSameDaySubscription(finalOrder),
                    ]).then(([holdHistory]) => {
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
                mp.useOfPack AS useOfPack,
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
              ORDER BY CASE WHEN mp.useOfPack = 'Add-on' THEN 1 ELSE 0 END, op.id ASC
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
        const isAddon =
            String(pack.useOfPack || "").trim().toLowerCase() === "add-on";
        for (let i = 0; i < qty; i++) {
            packages.push({
                orderPackageId: pack.orderPackageId,
                packageId: pack.packageId,
                displayName: pack.displayName,
                useOfPack: isAddon ? "Add-on" : "Main",
                isAddon,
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
            UNION ALL
            SELECT 1
            FROM ordercoupon oc
            INNER JOIN processorders po ON oc.orderId = po.id
            INNER JOIN orders o ON po.orderId = o.id
            WHERE o.userId = ?
              AND oc.couponId = ?
            LIMIT 1
        `;
        db.collectionofficer.query(sql, [userId, couponId, userId, couponId], (err, results) => {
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
            UNION ALL
            SELECT 1
            FROM ordercoupon oc
            INNER JOIN processorders po ON oc.orderId = po.id
            INNER JOIN orders o ON po.orderId = o.id
            WHERE o.userId = ?
              AND oc.couponId = ?
            LIMIT 1
        `;
        connection.query(sql, [userId, couponId, userId, couponId], (err, results) => {
            if (err) return reject(err);
            resolve(Boolean(results && results.length > 0));
        });
    });
};

/**
 * Insert applied coupon rows into ordercoupon table (orderId -> processorders.id)
 */
exports.saveOrderCouponsWithTransactionDao = (connection, processOrderId, couponIds = []) => {
    return new Promise((resolve, reject) => {
        const pOrderId = Number(processOrderId);
        const uniqueIds = [
            ...new Set(
                (Array.isArray(couponIds) ? couponIds : [])
                    .map((id) => Number(id))
                    .filter((id) => Number.isInteger(id) && id > 0),
            ),
        ];

        if (!Number.isInteger(pOrderId) || pOrderId <= 0 || uniqueIds.length === 0) {
            return resolve({ affectedRows: 0 });
        }

        const placeholders = uniqueIds.map(() => "(?, ?)").join(", ");
        const params = [];
        uniqueIds.forEach((cid) => {
            params.push(pOrderId, cid);
        });

        const sql = `INSERT INTO ordercoupon (orderId, couponId) VALUES ${placeholders}`;
        connection.query(sql, params, (err, result) => {
            if (err) return reject(err);
            resolve({ affectedRows: result?.affectedRows || 0 });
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
              AND LOWER(category) IN ('vouchers', 'giveaway', 'selling')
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
 * Fetch available giveaway vouchers (category = 'Giveaway', enabled/active, not expired, unused and unsent)
 */
exports.getAvailableGiveawayVouchersDao = () => {
    return new Promise((resolve, reject) => {
        const todayColombo = toColomboDateStr(new Date());
        const sql = `
            SELECT
                id, category, applicatedTo, code, type, percentage, status,
                checkLimit, priceLimit, fixDiscount, startDate, endDate,
                allowCount, usedCount, isSended
            FROM coupon
            WHERE LOWER(category) IN ('giveaway', 'giveaway voucher')
              AND LOWER(TRIM(COALESCE(status, ''))) IN ('enabled', 'active')
              AND (endDate IS NULL OR DATE(endDate) >= ?)
              AND (startDate IS NULL OR DATE(startDate) <= ?)
              AND COALESCE(usedCount, 0) = 0
              AND COALESCE(isSended, 0) = 0
        `;
        db.collectionofficer.query(sql, [todayColombo, todayColombo], (err, results) => {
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
              AND NOT EXISTS (
                SELECT 1
                FROM ordercoupon oc
                INNER JOIN processorders po ON oc.orderId = po.id
                INNER JOIN orders o ON po.orderId = o.id
                WHERE o.userId = ?
                  AND oc.couponId = coupon.id
              )
            `;
            params.push(userId, userId);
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
    fallbackCharge = null,
) => {
    return new Promise((resolve) => {
        if (isFreeDelivery || isPickup || !hasDeliveryItems) {
            return resolve("0.00");
        }
        if (
            fallbackCharge !== null &&
            fallbackCharge !== undefined &&
            fallbackCharge !== "" &&
            !isNaN(parseFloat(fallbackCharge)) &&
            parseFloat(fallbackCharge) >= 0
        ) {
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
                po.curDlvrCharge AS curDlvrCharge,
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
                    mp.useOfPack AS useOfPack,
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

                        let hasSameDaySubscriptionFreeDelivery = false;
                        if (!isSubscription && !isPickup && processOrderId) {
                            try {
                                const [subMatchRows] = await db.collectionofficer.promise().query(
                                    `SELECT po.id
                                     FROM processorders po
                                     INNER JOIN orders o ON o.id = po.orderId
                                     INNER JOIN processorders cur ON cur.id = ?
                                     WHERE o.userId = ?
                                       AND LOWER(TRIM(COALESCE(o.ordType, ''))) IN ('subcription', 'subscription')
                                       AND LOWER(TRIM(COALESCE(po.status, ''))) = 'ordered'
                                       AND COALESCE(po.isConfirmed, 0) = 1
                                       AND DATE(po.sheduleDate) = DATE(cur.sheduleDate)
                                     LIMIT 1`,
                                    [processOrderId, userId],
                                );
                                hasSameDaySubscriptionFreeDelivery =
                                    Array.isArray(subMatchRows) && subMatchRows.length > 0;
                            } catch (subErr) {
                                console.warn(
                                    "⚠️ [getInvoiceByOrderIdDao] same-day subscription check error:",
                                    subErr.message,
                                );
                            }
                        }

                        const storedDeliveryCharge =
                            invoice.curDlvrCharge != null && invoice.curDlvrCharge !== ""
                                ? invoice.curDlvrCharge
                                : invoice.deliveryCharge;
                        const isFreeDelivery =
                            Boolean(isFreeDeliveryCoupon) ||
                            hasSameDaySubscriptionFreeDelivery;

                        const deliveryFee = isSubscription
                            ? "0.00"
                            : await getDeliveryChargeDao(
                                isPickup,
                                hasDeliveryItems,
                                billingInfo.city,
                                isFreeDelivery,
                                storedDeliveryCharge,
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

                        const calculatedGrandTotal = Math.max(
                            0,
                            parseFloat(additionalItemsTotal) +
                                parseFloat(familyPackTotal) +
                                parseFloat(deliveryFee || 0) -
                                parseFloat(orderDiscount) -
                                parseFloat(couponDiscount),
                        ).toFixed(2);

                        // Use fullTotal directly from processorders if available (unless same-day subscription waived a stored deliveryCharge)
                        const hasWaivedStoredDelivery =
                            hasSameDaySubscriptionFreeDelivery &&
                            parseFloat(storedDeliveryCharge || 0) > 0;
                        const orderFullTotal =
                            !hasWaivedStoredDelivery &&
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
                            amountDue: `Rs. ${orderFullTotal}`,
                            isFreeDeliveryCoupon: !!isFreeDeliveryCoupon,
                            hasSameDaySubscriptionFreeDelivery,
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

const runInTransaction = async (work) => {
    const connection = await new Promise((resolve, reject) => {
        db.collectionofficer.getConnection((err, conn) => {
            if (err) return reject(err);
            resolve(conn);
        });
    });

    await new Promise((resolve, reject) => {
        connection.beginTransaction((err) => (err ? reject(err) : resolve()));
    });

    try {
        const result = await work(connection);
        await new Promise((resolve, reject) => {
            connection.commit((err) => (err ? reject(err) : resolve()));
        });
        return result;
    } catch (err) {
        await new Promise((resolve) => {
            connection.rollback(() => resolve());
        });
        throw err;
    } finally {
        connection.release();
    }
};

/**
 * Cancel a subscription within a single transaction:
 *  1. Update ordersubcriptions.grpStatus = 'Cancelled' and cancelFee = 2000
 *  2. Calculate (usedallocated - cancelFee) and add it to marketplaceusers.creditBalance
 *  3. Insert a record in subcriptiontransaction with mainOrderId, note, and amount
 *  4. At last, set ordersubcriptions.usedallocated = 0
 */
exports.cancelSubscriptionDao = async (orderId, userId, cancelFee = SUBSCRIPTION_CANCEL_FEE) => {
    const id = Number(orderId);
    if (!Number.isInteger(id) || id <= 0 || !userId) {
        throw httpError(400, "Invalid orderId or userId");
    }

    const parsedFee = Number(cancelFee);
    if (!Number.isFinite(parsedFee) || parsedFee < 0) {
        throw httpError(400, "Invalid cancel fee");
    }

    const connection = await db.collectionofficer.promise().getConnection();
    try {
        await connection.beginTransaction();

        const [rows] = await connection.query(
            `SELECT o.id AS orderId, os.grpStatus AS grpStatus, os.usedallocated AS usedallocated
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

        const currentStatus = String(rows[0].grpStatus || "Active").trim();
        const currentLower = currentStatus.toLowerCase();
        if (
            currentLower === "cancelled" ||
            currentLower === "canceled" ||
            currentLower === "cancel" ||
            currentLower === "finished"
        ) {
            throw httpError(409, `This subscription is already ${currentStatus}`);
        }

        const usedAllocatedCents = Math.round((Number(rows[0].usedallocated) || 0) * 100);
        const cancelFeeCents = Math.round(parsedFee * 100);
        const usedAllocated = Number((usedAllocatedCents / 100).toFixed(2));
        const refundAmount = Number(((usedAllocatedCents - cancelFeeCents) / 100).toFixed(2));

        await connection.query(
            `UPDATE ordersubcriptions
             SET grpStatus = ?, cancelFee = ?
             WHERE orderId = ?`,
            [SUBSCRIPTION_CANCELLED_STATUS, parsedFee, id],
        );

        const [userUpdate] = await connection.query(
            `UPDATE marketplaceusers
             SET creditBalance = COALESCE(creditBalance, 0) + ?
             WHERE id = ?`,
            [refundAmount, userId],
        );
        if (!userUpdate || userUpdate.affectedRows === 0) {
            throw httpError(404, "User not found");
        }

        await connection.query(
            `INSERT INTO subcriptiontransaction (mainOrderId, note, amount)
             VALUES (?, ?, ?)`,
            [id, SUBSCRIPTION_CANCEL_TRANSACTION_NOTE, refundAmount],
        );

        await connection.query(
            `UPDATE ordersubcriptions
             SET usedallocated = 0
             WHERE orderId = ?`,
            [id],
        );

        await connection.commit();
        return {
            orderId: String(id),
            status: SUBSCRIPTION_CANCELLED_STATUS,
            grpStatus: SUBSCRIPTION_CANCELLED_STATUS,
            cancelFee: parsedFee,
            usedAllocated,
            amount: refundAmount,
            refundAmount,
        };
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

    try {
        return await runInTransaction(async (connection) => {
            const lockedRows = await queryWithTx(
                connection,
                `SELECT
                    po.id AS processOrderId,
                    po.invNo,
                    po.qrCode,
                    po.orderId AS actualOrderId,
                    po.orderId,
                    po.fullTotal,
                    po.amount,
                    po.moneyPaid,
                    po.creditPaid,
                    po.isPaid,
                    po.isConfirmed,
                    po.sheduleDate,
                    po.deliveryCharge,
                    po.curDlvrCharge,
                    po.paymentMethod,
                    COALESCE(o.isPackage, 0) AS isPackage,
                    COALESCE(o.isFinalizeImdt, 0) AS isFinalizeImdt,
                    o.orderApp,
                    o.ordType,
                    o.delivaryMethod,
                    o.userId
                 FROM processorders po
                 LEFT JOIN orders o ON po.orderId = o.id
                 WHERE po.invNo = ? OR po.orderId = ? OR po.id = ?
                 ORDER BY po.id ASC
                 FOR UPDATE`,
                [identifier, identifier, identifier],
            );

            if (!lockedRows || lockedRows.length === 0) {
                return false;
            }

            let updatedAny = false;
            for (const row of lockedRows) {
                const wasConfirmed = Number(row.isConfirmed) === 1;
                const isDashOrder =
                    String(row.orderApp || "").trim().toLowerCase() === "dash";
                const pkgFlag = Number(row.isPackage || 0);
                const imdtFlag = Number(row.isFinalizeImdt || 0);
                const nextIsConfirmed =
                    isDashOrder || pkgFlag === 0 || imdtFlag !== 0 ? 1 : 0;

                const resolvedMoneyPaid =
                    Number(row.moneyPaid) > 0
                        ? Number(row.moneyPaid)
                        : amount ?? (row.fullTotal != null ? Number(row.fullTotal) : Number(row.amount || 0));
                const resolvedAmount =
                    Number(row.amount) > 0
                        ? Number(row.amount)
                        : amount ?? (row.fullTotal != null ? Number(row.fullTotal) : Number(row.amount || 0));

                const updRes = await queryWithTx(
                    connection,
                    `UPDATE processorders
                     SET isPaid = 1,
                         paymentMethod = 'Card',
                         moneyPaid = ?,
                         amount = ?,
                         isConfirmed = ?
                     WHERE id = ?`,
                    [resolvedMoneyPaid, resolvedAmount, nextIsConfirmed, row.processOrderId],
                );
                if (updRes && updRes.affectedRows > 0) {
                    updatedAny = true;
                }

                if (
                    (!wasConfirmed && nextIsConfirmed === 1) ||
                    (isDashOrder && nextIsConfirmed === 1)
                ) {
                    await exports.ensureProcessOrderQrCodeWithTransaction(connection, row);
                }
            }

            return updatedAny;
        });
    } catch (err) {
        console.error("❌ Error in markOrderPaidDao:", err);
        throw err;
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
            o.ordType,
            o.sheduleType,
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

    const normalizedOneTime = [];
    const normalizedRecurringFromPo = [];

    for (const r of rows || []) {
        const isRecRow =
            isSubscriptionOrdType(r.ordType) ||
            (r.sheduleType &&
                String(r.sheduleType).trim().toLowerCase() !== "one time");
        const entry = {
            ...r,
            isRecurring: Boolean(isRecRow),
        };
        if (isRecRow) {
            normalizedRecurringFromPo.push(entry);
        } else {
            normalizedOneTime.push(entry);
        }
    }

    // Also evaluate active recurring / subscription schedules from ordersubcriptions
    // (excludes paused dates and already-confirmed / cancelled deliveries)
    const recurringMatches = [...normalizedRecurringFromPo];
    const seenRecurringKeys = new Set(
        normalizedRecurringFromPo.map((r) => `${r.orderId}:${r.sheduleDate}`),
    );

    if (userId) {
        const [subRows] = await promiseDb.query(
            `
            SELECT
                o.id AS orderId,
                o.userId,
                o.fullName,
                o.isPackage,
                o.isFinalizeImdt,
                o.ordType,
                o.sheduleType,
                o.createdAt,
                os.id AS subscriptionId,
                os.packPrice,
                os.remainOrdCount,
                os.grpStatus,
                CASE WHEN COALESCE(o.isPackage, 0) = 0 THEN DATE_FORMAT(?, '%Y-%m-%d') ELSE DATE_FORMAT(?, '%Y-%m-%d') END AS targetSheduleDate,
                (
                    SELECT p.id
                    FROM collection_officer.processorders p
                    WHERE p.orderId = o.id
                      AND DATE(p.sheduleDate) = (CASE WHEN COALESCE(o.isPackage, 0) = 0 THEN DATE(?) ELSE DATE(?) END)
                    ORDER BY p.id DESC
                    LIMIT 1
                ) AS isHaveProcessordrId,
                (
                    SELECT p.invNo
                    FROM collection_officer.processorders p
                    WHERE p.orderId = o.id
                      AND DATE(p.sheduleDate) = (CASE WHEN COALESCE(o.isPackage, 0) = 0 THEN DATE(?) ELSE DATE(?) END)
                    ORDER BY p.id DESC
                    LIMIT 1
                ) AS existingInvNo,
                (
                    SELECT COALESCE(p.isConfirmed, 0)
                    FROM collection_officer.processorders p
                    WHERE p.orderId = o.id
                      AND DATE(p.sheduleDate) = (CASE WHEN COALESCE(o.isPackage, 0) = 0 THEN DATE(?) ELSE DATE(?) END)
                    ORDER BY p.id DESC
                    LIMIT 1
                ) AS existingIsConfirmed,
                (
                    SELECT p.status
                    FROM collection_officer.processorders p
                    WHERE p.orderId = o.id
                      AND DATE(p.sheduleDate) = (CASE WHEN COALESCE(o.isPackage, 0) = 0 THEN DATE(?) ELSE DATE(?) END)
                    ORDER BY p.id DESC
                    LIMIT 1
                ) AS existingStatus
            FROM collection_officer.orders o
            INNER JOIN collection_officer.ordersubcriptions os ON o.id = os.orderId
            WHERE o.userId = ?
              AND LOWER(TRIM(COALESCE(os.grpStatus, 'Active'))) = 'active'
              AND DATE(os.lastSheduleDate) >= (CASE WHEN COALESCE(o.isPackage, 0) = 0 THEN DATE(?) ELSE DATE(?) END)
              AND os.allSheduleDates LIKE CONCAT('%"', CASE WHEN COALESCE(o.isPackage, 0) = 0 THEN DATE_FORMAT(?, '%Y-%m-%d') ELSE DATE_FORMAT(?, '%Y-%m-%d') END, '"%')
              AND o.id NOT IN (
                  SELECT pod.orderId
                  FROM collection_officer.orderpauseddates pod
                  WHERE DATE(pod.pauseDate) = (CASE WHEN COALESCE(o.isPackage, 0) = 0 THEN DATE(?) ELSE DATE(?) END)
              )
              AND (o.isPackage = 0 OR (o.isPackage = 1 AND o.isFinalizeImdt = 1))
            ORDER BY o.id ASC
            `,
            [
                alaCarteDate, pkgDate,
                alaCarteDate, pkgDate,
                alaCarteDate, pkgDate,
                alaCarteDate, pkgDate,
                alaCarteDate, pkgDate,
                userId,
                alaCarteDate, pkgDate,
                alaCarteDate, pkgDate,
                alaCarteDate, pkgDate,
            ],
        );

        for (const s of subRows || []) {
            if (Number(s.existingIsConfirmed) === 1) continue;
            if (String(s.existingStatus || "").trim().toLowerCase() === "cancelled") continue;

            const targetYmd = formatDateYmd(s.targetSheduleDate) || pkgDate;
            const key = `${s.orderId}:${targetYmd}`;
            if (seenRecurringKeys.has(key)) continue;
            seenRecurringKeys.add(key);

            recurringMatches.push({
                orderId: s.orderId,
                userId: s.userId,
                fullName: s.fullName,
                isPackage: s.isPackage,
                isFinalizeImdt: s.isFinalizeImdt,
                ordType: s.ordType || "Regular",
                sheduleType: s.sheduleType,
                total: s.packPrice ?? null,
                createdAt: s.createdAt,
                processOrderId: s.isHaveProcessordrId || null,
                isHaveProcessordrId: s.isHaveProcessordrId || null,
                invNo: s.existingInvNo || null,
                sheduleDate: targetYmd,
                status: s.existingStatus || "Ordered",
                isFinalized: 0,
                isConfirmed: 0,
                isRecurring: true,
                orderType: isSubscriptionOrdType(s.ordType)
                    ? "subscription"
                    : "recurring",
            });
        }
    }

    const combinedOrders = [...normalizedOneTime, ...recurringMatches];

    const resolvedOrderDate =
        combinedOrders.length > 0 && combinedOrders[0].createdAt
            ? new Date(combinedOrders[0].createdAt).toISOString().slice(0, 10)
            : new Date(new Date(alaCarteDate).getTime() - 2 * 86400000)
                .toISOString()
                .slice(0, 10);

    return {
        sheduleDate: alaCarteDate,
        packageDate: pkgDate,
        orderDate: resolvedOrderDate,
        count: combinedOrders.length,
        orders: combinedOrders,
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

async function checkConfirmedSubscriptionOnDateDao(userId, scheduleDate, connection = null) {
    const dateStr = formatDateYmd(scheduleDate);
    if (!userId || !dateStr) {
        return {
            hasConfirmedSubscription: false,
            orderId: null,
            processOrderId: null,
            sheduleDate: dateStr || null,
        };
    }

    const sql = `
        SELECT
            o.id AS orderId,
            po.id AS processOrderId,
            DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') AS sheduleDate,
            o.ordType,
            po.status,
            po.isConfirmed
        FROM collection_officer.processorders po
        INNER JOIN collection_officer.orders o ON o.id = po.orderId
        WHERE o.userId = ?
          AND LOWER(TRIM(COALESCE(o.ordType, ''))) IN ('subscription', 'subscribtion', 'subcription')
          AND LOWER(TRIM(COALESCE(po.status, ''))) = 'ordered'
          AND COALESCE(po.isConfirmed, 0) = 1
          AND DATE(po.sheduleDate) = DATE(?)
        ORDER BY po.id DESC
        LIMIT 1
    `;

    const rows = connection
        ? await queryWithTx(connection, sql, [userId, dateStr])
        : (await db.collectionofficer.promise().query(sql, [userId, dateStr]))[0];

    if (!rows || rows.length === 0) {
        return {
            hasConfirmedSubscription: false,
            orderId: null,
            processOrderId: null,
            sheduleDate: dateStr,
        };
    }

    return {
        hasConfirmedSubscription: true,
        orderId: rows[0].orderId,
        processOrderId: rows[0].processOrderId,
        sheduleDate: rows[0].sheduleDate || dateStr,
    };
}

exports.getOrdersForSheduleDate = getOrdersForSheduleDate;
exports.getLatestScheduleDateForUser = getLatestScheduleDateForUser;
exports.checkConfirmedSubscriptionOnDateDao = checkConfirmedSubscriptionOnDateDao;

const POPUP_ORDER_STATUS = "Ready to Confirm";

const formatScheduleLabel = (rawDate) => {
    const d = parseDateOnlyValue(rawDate);
    if (!d) return rawDate ? String(rawDate) : "N/A";
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${months[d.getMonth()]} ${String(d.getDate()).padStart(2, "0")}, ${d.getFullYear()}`;
};

const loadSubscriptionDelivery = async (promiseDb, { orderId, sheduleDate, userId }) => {
    const targetYmd = formatDateYmd(sheduleDate);
    if (!orderId || !targetYmd) {
        const err = new Error("Invalid orderId or sheduleDate");
        err.statusCode = 400;
        throw err;
    }

    const [orderRows] = await promiseDb.query(
        `SELECT o.id, o.userId, o.ordType, o.isPackage, o.delivaryMethod, o.sheduleTime, o.sheduleType,
                os.id AS subscriptionId, os.packPrice, os.allPackPrice, os.allocatedAmount, os.usedallocated,
                os.remainOrdCount, os.grpStatus, os.allSheduleDates
         FROM collection_officer.orders o
         LEFT JOIN collection_officer.ordersubcriptions os ON os.orderId = o.id
         WHERE o.id = ? AND o.userId = ?
         LIMIT 1`,
        [orderId, userId],
    );
    if (!orderRows || orderRows.length === 0) {
        return { existingProcessOrderId: null, template: null, orderMeta: null };
    }
    const orderMeta = orderRows[0];

    const [pausedRows] = await promiseDb.query(
        `SELECT id FROM collection_officer.orderpauseddates
         WHERE orderId = ? AND DATE(pauseDate) = DATE(?)
         LIMIT 1`,
        [orderId, targetYmd],
    );
    if (pausedRows && pausedRows.length > 0) {
        const err = new Error("This scheduled delivery is paused.");
        err.statusCode = 400;
        throw err;
    }

    const [existingRows] = await promiseDb.query(
        `SELECT id, invNo, isConfirmed, status
         FROM collection_officer.processorders
         WHERE orderId = ?
           AND DATE_FORMAT(sheduleDate, '%Y-%m-%d') = ?
           AND LOWER(TRIM(COALESCE(status, ''))) <> 'cancelled'
         ORDER BY id DESC
         LIMIT 1`,
        [orderId, targetYmd],
    );
    const existingProcessOrderId = existingRows?.[0]?.id || null;

    const [templateRows] = await promiseDb.query(
        `SELECT p.*,
                (
                    SELECT d.charge
                    FROM collection_officer.deliverycharge d
                    WHERE LOWER(d.city) = LOWER(COALESCE(
                        (SELECT oh.city FROM collection_officer.orderhouse oh WHERE oh.orderId = ? LIMIT 1),
                        (SELECT oa.city FROM collection_officer.orderapartment oa WHERE oa.orderId = ? LIMIT 1)
                    ))
                    LIMIT 1
                ) AS resolvedCityDeliveryCharge
         FROM collection_officer.processorders p
         WHERE p.id = (
             SELECT MIN(p2.id)
             FROM collection_officer.processorders p2
             WHERE p2.orderId = ?
         )
         LIMIT 1`,
        [orderId, orderId, orderId],
    );
    const template = templateRows?.[0] || null;

    return {
        existingProcessOrderId,
        existingProcessOrder: existingRows?.[0] || null,
        template,
        orderMeta,
    };
};

exports.loadSubscriptionDelivery = loadSubscriptionDelivery;

exports.getSubscriptionDeliveryConfirmationDao = async ({
    orderId,
    sheduleDate,
    userId,
    buyerType = "Retail",
}) => {
    const promiseDb = db.collectionofficer.promise();
    const { existingProcessOrderId, existingProcessOrder, template, orderMeta } =
        await loadSubscriptionDelivery(promiseDb, {
            orderId,
            sheduleDate,
            userId,
        });

    if (!orderMeta || (!existingProcessOrderId && !template)) {
        return null;
    }

    const targetProcessOrderId = existingProcessOrderId || template.id;

    const [orderDetails, packages, additionalItems] = await Promise.all([
        exports.getRetailOrderByIdDao(targetProcessOrderId, userId, targetProcessOrderId),
        exports.getOrderPackageDetailsDao(targetProcessOrderId),
        exports.getOrderAdditionalItemsDao(targetProcessOrderId, targetProcessOrderId),
    ]);

    const scheduleLabel = formatScheduleLabel(sheduleDate);
    const isSub = isSubscriptionOrdType(orderMeta.ordType);

    if (existingProcessOrderId) {
        const resolvedInvNo =
            existingProcessOrder?.invNo || orderDetails?.invoiceNo || orderDetails?.invNo || null;
        return {
            processOrderId: existingProcessOrderId,
            subscriptionDelivery: { orderId: Number(orderId), sheduleDate },
            isConfirmed: Number(orderDetails?.isConfirmed) === 1,
            invoiceNumber: resolvedInvNo,
            statusLabel: POPUP_ORDER_STATUS,
            schedule: {
                date: scheduleLabel,
                timeSlot: orderDetails?.sheduleTime || null,
            },
            details: {
                invoiceNumber: resolvedInvNo,
                statusLabel: POPUP_ORDER_STATUS,
                scheduledDate: scheduleLabel,
                timeSlot: orderDetails?.sheduleTime || null,
            },
            order: {
                ...orderDetails,
                processOrderId: existingProcessOrderId,
                sheduleDate,
                buyerType: buyerType || "Retail",
            },
            packages: packages || [],
            additionalItems: additionalItems || [],
        };
    }

    // Template preview (processorders record not created yet)
    const isPickup =
        String(orderMeta.delivaryMethod || "").trim().toUpperCase() === "PICKUP";
    const resolvedDeliveryCharge = isSub || isPickup
        ? 0
        : round2(
              parseFloat(
                  template?.resolvedCityDeliveryCharge ?? template?.deliveryCharge ?? 0,
              ) || 0,
          );

    const sameDaySubMatch =
        !isSub && !isPickup
            ? await checkConfirmedSubscriptionOnDateDao(userId, sheduleDate)
            : null;

    const previewOrder = {
        ...orderDetails,
        id: Number(orderId),
        processOrderId: null,
        invoiceNo: null,
        invNo: null,
        sheduleDate,
        scheduleDate: sheduleDate,
        processStatus: "Ordered",
        status: "Ordered",
        isConfirmed: 0,
        isCoupon: 0,
        couponId: null,
        couponType: null,
        couponValue: 0,
        curDlvrCharge: null,
        deliveryCharge: resolvedDeliveryCharge,
        hasSameDaySubscriptionFreeDelivery: Boolean(
            sameDaySubMatch?.hasConfirmedSubscription,
        ),
        matchedSubscriptionDate: sameDaySubMatch?.sheduleDate || null,
        buyerType: buyerType || "Retail",
        ...(isSub
            ? {
                  paymentMethod: "Card",
                  isPaid: 1,
                  creditPaid: 0,
                  moneyPaid: parseFloat(orderMeta.allPackPrice ?? orderMeta.packPrice ?? orderDetails?.fullTotal ?? 0) || 0,
                  amount: parseFloat(orderMeta.allPackPrice ?? orderMeta.packPrice ?? orderDetails?.fullTotal ?? 0) || 0,
              }
            : {
                  isPaid: 0,
                  creditPaid: 0,
                  moneyPaid: 0,
                  amount: 0,
              }),
    };

    return {
        processOrderId: null,
        subscriptionDelivery: { orderId: Number(orderId), sheduleDate },
        isConfirmed: false,
        invoiceNumber: null,
        statusLabel: POPUP_ORDER_STATUS,
        schedule: {
            date: scheduleLabel,
            timeSlot: orderDetails?.sheduleTime || null,
        },
        details: {
            invoiceNumber: null,
            statusLabel: POPUP_ORDER_STATUS,
            scheduledDate: scheduleLabel,
            timeSlot: orderDetails?.sheduleTime || null,
        },
        order: previewOrder,
        packages: packages || [],
        additionalItems: additionalItems || [],
    };
};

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
    const searchId = processOrderId || orderId;

    if (!searchId) {
        throw new Error("orderId or processOrderId is required");
    }

    return runInTransaction(async (connection) => {
        let userClause = "";
        const queryParams = [searchId, searchId, searchId];
        if (userId) {
            userClause = " AND (o.userId = ? OR ? IS NULL)";
            queryParams.push(userId, userId);
        }
        queryParams.push(searchId);

        const rows = await queryWithTx(
            connection,
            `SELECT po.id AS processOrderId, po.invNo, po.qrCode,
                    po.orderId AS actualOrderId, po.orderId,
                    po.fullTotal, po.amount, po.moneyPaid, po.creditPaid,
                    po.isPaid, po.isConfirmed, po.sheduleDate,
                    po.deliveryCharge, po.curDlvrCharge, po.paymentMethod,
                    o.isPackage, o.isFinalizeImdt, o.orderApp, o.ordType, o.delivaryMethod, o.userId
             FROM collection_officer.processorders po
             INNER JOIN collection_officer.orders o ON po.orderId = o.id
             WHERE (po.id = ? OR po.orderId = ? OR o.id = ?)
               ${userClause}
             ORDER BY (po.id = ?) DESC
             LIMIT 1
             FOR UPDATE`,
            queryParams,
        );

        if (!rows || rows.length === 0) {
            throw new Error("Order not found.");
        }

        const order = rows[0];
        const realProcessOrderId = order.processOrderId;
        const wasConfirmed = Number(order.isConfirmed) === 1;

        const orderFullTotal = parseFloat(order.fullTotal) || 0;
        const existingCreditPaid = parseFloat(order.creditPaid) || 0;

        // Card pay amount (money paid via gateway)
        const cardPaidAmount =
            moneyPaid != null
                ? parseFloat(moneyPaid)
                : amount != null
                  ? parseFloat(amount)
                  : Math.max(0, orderFullTotal - existingCreditPaid);

        // Full total paid amount for this order
        const totalAmount =
            amount != null
                ? parseFloat(amount)
                : orderFullTotal > 0
                  ? orderFullTotal
                  : cardPaidAmount + existingCreditPaid;

        const isDashOrder =
            String(order.orderApp || "").trim().toLowerCase() === "dash";
        const pkgFlag = Number(order.isPackage || 0);
        const imdtFlag = Number(order.isFinalizeImdt || 0);
        const nextIsConfirmed =
            isDashOrder || pkgFlag === 0 || imdtFlag !== 0 ? 1 : 0;

        await queryWithTx(
            connection,
            `UPDATE collection_officer.processorders
             SET isPaid = 1,
                 paymentMethod = 'Card',
                 amount = ?,
                 moneyPaid = ?,
                 isConfirmed = ?
             WHERE id = ?`,
            [totalAmount, cardPaidAmount, nextIsConfirmed, realProcessOrderId],
        );

        if (
            (!wasConfirmed && nextIsConfirmed === 1) ||
            (isDashOrder && nextIsConfirmed === 1)
        ) {
            await exports.ensureProcessOrderQrCodeWithTransaction(connection, order);
        }

        return {
            success: true,
            message: "Payment reminder order updated successfully.",
            processOrderId: realProcessOrderId,
            invNo: order.invNo,
            orderId: order.orderId,
            userId: order.userId,
        };
    });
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
                    mp.useOfPack AS useOfPack,
                    COALESCE(op.qty, 1) AS qty,
                    mp.packageFee AS packageFee,
                    mp.quarterlyPrice AS quarterlyPrice,
                    mp.halfYearPrice AS halfYearPrice,
                    mp.annualPrice AS annualPrice
                 FROM orderpackage op
                 JOIN marketplacepackages mp ON mp.id = op.packageId
                 WHERE op.orderId = (
                     SELECT p2.id
                     FROM processorders p2
                     JOIN orderpackage op2 ON op2.orderId = p2.id
                     WHERE p2.orderId = ?
                     ORDER BY p2.id ASC
                     LIMIT 1
                 )
                 ORDER BY CASE WHEN mp.useOfPack = 'Add-on' THEN 1 ELSE 0 END, op.id ASC`,
                [parentOrderId],
            )
            : Promise.resolve([[]]),
    ]);

    const subscribedPackages = (packageRows || []).map((p) => {
        const qty = parseInt(p.qty, 10) || 1;
        const unitPrice = resolveSubscriptionPackagePrice(p, {
            validityPeriod: head.validityPeriod,
            ordType: head.ordType,
            scheduleType: head.scheduleType,
        });
        const safeUnitPrice = unitPrice != null ? unitPrice : 0;
        const isAddon =
            String(p.useOfPack || "").trim().toLowerCase() === "add-on";

        return {
            packageId: p.packageId != null ? Number(p.packageId) : null,
            packageName: p.packageName || null,
            useOfPack: isAddon ? "Add-on" : "Main",
            isAddon,
            qty,
            price: safeUnitPrice,
            totalPrice: round2(safeUnitPrice * qty),
        };
    });

    const mainPkg =
        subscribedPackages.find((p) => !p.isAddon) ||
        subscribedPackages[0] ||
        null;
    const perOrderTotal =
        subscribedPackages.length > 0
            ? round2(
                  subscribedPackages.reduce(
                      (sum, p) => sum + (Number(p.totalPrice) || 0),
                      0,
                  ),
              )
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
        packageId: mainPkg ? mainPkg.packageId : null,
        packageName: mainPkg ? mainPkg.packageName : null,
        packagePrice: mainPkg ? mainPkg.price : null,
        perOrderTotal,
        subscribedPackages,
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