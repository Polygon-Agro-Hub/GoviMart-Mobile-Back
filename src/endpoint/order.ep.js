const asyncHandler = require("express-async-handler");
const RetailOrderDao = require("../dao/order.dao");
const cartDao = require("../dao/cart.dao");
const customerDao = require("../dao/customer.dao");
const ProductDao = require("../dao/product.dao");
const orderSmsService = require("../services/sms/order-sms.service");
const giveawayVoucherEmailService = require("../services/email/giveaway-voucher-email.service");
// Risk 4-C: server-side payment verification via gateway (do not trust client isPaid)
const paymentGatewayFactory = require("../services/payment/payment.factory");

const {
    couponValidationSchema,
    createOrderSchema,
} = require("../validations/order.validations");
const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
const timezone = require("dayjs/plugin/timezone");

dayjs.extend(utc);
dayjs.extend(timezone);

const TZ = "Asia/Colombo";

const toColombo = (value) => {
    if (!value) return null;
    const d =
        typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())
            ? dayjs.tz(value.trim(), TZ)
            : dayjs(value).tz(TZ);
    return d.isValid() ? d : null;
};

// In-flight concurrency lock to prevent duplicate order creation (Risk 3.A)
const activeOrderLocks = new Set();
exports.getRetailOrderHistory = async (req, res) => {
    try {
        const { userId } = req.user;

        const orderHistory = await RetailOrderDao.getRetailOrderHistoryDao(userId);

        res.status(200).json({
            status: true,
            message: "Order history fetched successfully.",
            orderHistory,
        });
    } catch (err) {
        console.error("❌ Error fetching order history:", err);
        res.status(500).json({
            status: false,
            message: "Failed to fetch order history.",
        });
    }
};

exports.getRecurringOrderDetails = async (req, res) => {
    try {
        const userId = req.user?.userId ?? req.user?.id;
        const { parentOrderId } = req.params;

        const recurringOrder = await RetailOrderDao.getRecurringOrderDetailsDao(
            parentOrderId,
            userId,
        );

        res.status(200).json({
            status: true,
            message: "Recurring order details fetched successfully.",
            recurringOrder,
        });
    } catch (err) {
        console.error(
            "❌ Error fetching recurring order details for:",
            req.params.parentOrderId,
            err,
        );
        const msg = err?.message || String(err);
        const notFound = /not found|unauthorized|not a recurring/i.test(msg);
        res.status(notFound ? 404 : 500).json({
            status: false,
            message: notFound ? msg : "Failed to fetch recurring order details.",
        });
    }
};

exports.getPausableDates = async (req, res) => {
    try {
        const userId = req.user?.userId ?? req.user?.id;
        const { orderId } = req.params;
        if(!orderId)
            console.error("❌ error in backend: not found orderId");

        const pauseInfo = await RetailOrderDao.getPausableDatesDao(orderId, userId);

        res.status(200).json({
            status: true,
            message: "Pausable dates fetched successfully.",
            pauseInfo,
        });
    } catch (err) {
        console.error("❌ Error fetching pausable dates:", req.params.orderId, err);
        res.status(err.statusCode || 500).json({
            status: false,
            message: err.statusCode ? err.message : "Failed to fetch pausable dates.",
        });
    }
};

exports.pauseOrders = async (req, res) => {
    try {
        const userId = req.user?.userId ?? req.user?.id;
        const { orderId, pauseDates } = req.body;

        const result = await RetailOrderDao.pauseOrdersDao(orderId, userId, pauseDates);

        res.status(200).json({
            status: true,
            message: "Orders paused successfully.",
            data: result,
        });
    } catch (err) {
        console.error("❌ Error pausing orders:", req.body?.orderId, err);
        res.status(err.statusCode || 500).json({
            status: false,
            message: err.statusCode ? err.message : "Failed to pause orders.",
        });
    }
};

exports.getPausedDates = async (req, res) => {
    try {
        const userId = req.user?.userId ?? req.user?.id;
        const { orderId } = req.params;

        const pausedData = await RetailOrderDao.getPausedDatesDao(orderId, userId);

        res.status(200).json({
            status: true,
            message: "Paused dates fetched successfully.",
            ...pausedData,
            data: pausedData,
        });
    } catch (err) {
        console.error("❌ Error fetching paused dates:", req.params.orderId, err);
        res.status(err.statusCode || 500).json({
            status: false,
            message: err.statusCode ? err.message : "Failed to fetch paused dates.",
        });
    }
};

exports.cancelSubscription = async (req, res) => {
    try {
        const userId = req.user?.userId ?? req.user?.id;
        const { orderId } = req.body;

        const result = await RetailOrderDao.cancelSubscriptionDao(orderId, userId);

        res.status(200).json({
            status: true,
            message: "Subscription cancelled successfully.",
            data: result,
        });
    } catch (err) {
        console.error("❌ Error cancelling subscription:", req.body?.orderId, err);
        res.status(err.statusCode || 500).json({
            status: false,
            message: err.statusCode ? err.message : "Failed to cancel subscription.",
        });
    }
};

exports.getRetailOrderById = async (req, res) => {
    try {
        const { orderId } = req.params;
        const processOrderId = req.query?.processOrderId;
        const { userId } = req.user;
        const targetId = processOrderId || orderId;


        const order = await RetailOrderDao.getRetailOrderByIdDao(targetId, userId, processOrderId);

        res.status(200).json({
            status: true,
            message: "Order fetched successfully.",
            order,
        });
    } catch (err) {
        console.error("❌ Error fetching order for orderId:", req.params.orderId, err);
        res.status(500).json({
            status: false,
            message: "Failed to fetch order.",
        });
    }
};

exports.getOrderPackages = async (req, res) => {
    try {
        const { orderId } = req.params;

        const packages = await RetailOrderDao.getOrderPackageDetailsDao(orderId);

        res.json({
            status: true,
            message: "Packages fetched successfully",
            data: packages
        });
    } catch (error) {
        console.error('❌ Error in getPackagesByOrderId:', error);
        res.status(500).json({
            status: false,
            message: error?.toString() || 'Unknown server error'
        });
    }
};

exports.getOrderAdditionalItems = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { processOrderId } = req.query;

        const additionalItems = await RetailOrderDao.getOrderAdditionalItemsDao(orderId, processOrderId);

        res.json({
            status: true,
            message: "Additional items fetched successfully",
            data: additionalItems
        });


    } catch (error) {
        console.error('❌ Error in getOrderAdditionalItems:', error);
        res.status(500).json({
            status: false,
            message: error?.toString() || 'Unknown server error'
        });
    }
};

exports.getOrderCancelAdditionalItems = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { processOrderId } = req.query;

        const additionalItems = await RetailOrderDao.getOrderCancelAdditionalItemsDao(orderId, processOrderId);

        res.json({
            status: true,
            message: "Cancel order additional items fetched successfully",
            data: additionalItems
        });
    } catch (error) {
        console.error("❌ Error in getOrderCancelAdditionalItems:", error);
        res.status(500).json({
            status: false,
            message: error?.toString() || "Unknown server error"
        });
    }
};

const isFreeDeliveryCouponType = (type) => {
    if (!type) return false;
    const t = String(type).toLowerCase();
    return type === 'Free Delivery' || type === 'Free Delivary' || (t.includes('free') && t.includes('deliv'));
};

const isPackageOnlyCoupon = (applicatedTo) =>
    String(applicatedTo || "").trim().toLowerCase() === "package only";

const validateCouponEligibility = (
    couponData,
    { deliveryMethod, currentDate = new Date(), alreadyUsed = false } = {}
) => {
    if (!couponData) {
        return { ok: false, statusCode: 404, message: "Coupon not found." };
    }

    const statusLower = String(couponData.status || "").toLowerCase();
    if (statusLower !== "enabled" && statusLower !== "active") {
        return { ok: false, statusCode: 404, message: "Coupon doesn't available now." };
    }

    const isFreeDeliveryCoupon = isFreeDeliveryCouponType(couponData.type);
    if (isFreeDeliveryCoupon && String(deliveryMethod || "").toLowerCase() === "pickup") {
        return {
            ok: false,
            statusCode: 400,
            message: "Delivery-free coupons cannot be applied to In-store Pickup orders.",
        };
    }

    const now = dayjs(currentDate).tz(TZ);

    // Valid from 00:00:00.000 on the start date
    const startDate = toColombo(couponData.startDate)?.startOf("day") || null;
    // Valid until 23:59:59.999 on the end date
    const endDate = toColombo(couponData.endDate)?.endOf("day") || null;

    if (startDate && now.isBefore(startDate)) {
        return {
            ok: false,
            statusCode: 400,
            message: `This coupon will be valid from ${startDate.format("YYYY-MM-DD")}`,
        };
    }

    if (endDate && now.isAfter(endDate)) {
        return {
            ok: false,
            statusCode: 400,
            message: `This coupon has expired on ${endDate.format("YYYY-MM-DD")} at midnight (11:59 PM).`,
        };
    }

    const categoryLower = String(couponData.category || "").toLowerCase();
    const isVoucher = categoryLower === "vouchers";
    const isGiveaway = categoryLower === "giveaway";
    const isSelling = categoryLower === "selling";
    const rawAllowCount = Number(couponData.allowCount) || 0;
    const effectiveAllowCount = isGiveaway && rawAllowCount <= 0 ? 1 : rawAllowCount;
    const usedCount = Number(couponData.usedCount) || 0;

    if (isVoucher || isGiveaway) {
        if (effectiveAllowCount <= 0 || usedCount >= effectiveAllowCount) {
            return {
                ok: false,
                statusCode: 400,
                message: "The coupon has already reached its maximum number of uses.",
            };
        }
    } else if (isSelling && rawAllowCount > 0 && usedCount >= rawAllowCount) {
        return {
            ok: false,
            statusCode: 400,
            message: "The voucher has already reached its maximum number of uses.",
        };
    }

    if (alreadyUsed) {
        return {
            ok: false,
            statusCode: 400,
            message: isVoucher || isGiveaway || isSelling
                ? "You have already used this voucher."
                : "You have already used this coupon.",
        };
    }

    return {
        ok: true,
        isFreeDeliveryCoupon,
        isVoucher: isVoucher || isGiveaway || isSelling,
        isSelling,
    };
};

exports.checkCouponAvalability = async (req, res) => {
    try {
        const userId = req.user?.id || req.user?.userId;
        const { coupon, deliveryMethod } = await couponValidationSchema.validateAsync(req.body);

        const currentDate = new Date();
        let discount = 0;

        const formatPrice = (price) => {
            return parseFloat(price).toLocaleString("en-US", {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
            });
        };

        const couponData = await RetailOrderDao.getCouponDetailsDao(coupon);

        if (!couponData) {
            return res.status(404).json({
                status: false,
                message: "Coupon not found.",
                discount,
            });
        }

        const alreadyUsed = await RetailOrderDao.hasUserUsedCouponDao(userId, couponData.id);
        const eligibility = validateCouponEligibility(couponData, {
            deliveryMethod,
            currentDate,
            alreadyUsed,
        });

        if (!eligibility.ok) {
            return res.status(eligibility.statusCode).json({
                status: false,
                message: eligibility.message,
                discount,
            });
        }

        const isFreeDeliveryCoupon = eligibility.isFreeDeliveryCoupon;
        const packageOnly = isPackageOnlyCoupon(couponData.applicatedTo);

        // ── Resolve cart or subscription package total ──────────────────────
        let hasPackages = false;
        let packageTotal = 0;
        let entireOrderTotal = 0;

        if (req.body.isSubscription) {
            hasPackages = true;
            packageTotal = Number(req.body.packageTotal) || 0;
            entireOrderTotal = packageTotal;
        } else {
            let effectiveCartId = req.body.cartId;
            if (effectiveCartId) {
                const belongsToUser = await RetailOrderDao.validateCartDao(effectiveCartId, userId);
                if (!belongsToUser) effectiveCartId = null; // ignore foreign cartId, fall back to user's own cart
            }

            const dbCartObj = await RetailOrderDao.getUserCartTotalDao(userId, effectiveCartId);
            hasPackages = (dbCartObj?.packageCount || 0) > 0;
            packageTotal = dbCartObj?.packageTotal || 0;
            entireOrderTotal = dbCartObj?.price || 0;
        }

        if (packageOnly && !hasPackages) {
            return res.status(400).json({
                status: false,
                message: "Valid only for orders containing at least one package.",
                discount: 0,
            });
        }

        const applicableTotal = packageOnly ? packageTotal : entireOrderTotal;

        const minPurchaseError = () =>
            res.status(400).json({
                status: false,
                message: packageOnly
                    ? `This coupon is valid only for packages in your order. A minimum package total of Rs. ${formatPrice(couponData.priceLimit)} is required.`
                    : `This coupon is valid for minimum purchase of Rs. ${formatPrice(couponData.priceLimit)}`,
                discount: 0,
            });

        if (couponData.type === "Percentage") {
            if (couponData.checkLimit === 1 && applicableTotal < couponData.priceLimit) {
                return minPurchaseError();
            }
            discount = (applicableTotal * couponData.percentage) / 100;
        } else if (couponData.type === "Fixed Amount") {
            const rawFixDiscount = parseFloat(couponData.fixDiscount) || 0;
            if (couponData.checkLimit === 1 && applicableTotal < couponData.priceLimit) {
                return minPurchaseError();
            }
            const label = eligibility.isVoucher ? "voucher" : "coupon";
            if (rawFixDiscount >= applicableTotal) {
                return res.status(400).json({
                    status: false,
                    message: packageOnly
                        ? `Package total must be greater than the ${label} value.`
                        : `Order total must be greater than the ${label} value.`,
                    discount: 0,
                });
            }
            discount = rawFixDiscount;
        } else if (isFreeDeliveryCoupon) {
            if (couponData.checkLimit === 1 && applicableTotal < couponData.priceLimit) {
                return minPurchaseError();
            }
            discount = 0;
        } else {
            return res.status(400).json({
                status: false,
                message: "Invalid coupon type.",
                discount: 0,
            });
        }

        return res.status(200).json({
            status: true,
            message: eligibility.isVoucher ? "Voucher is valid." : "Coupon is valid.",
            couponId: couponData.id,
            id: couponData.id,
            category: couponData.category || "Promos",
            applicatedTo: couponData.applicatedTo || "Entire Value",
            discount: parseFloat(Number(discount).toFixed(2)) || 0,
            discountFormatted: formatPrice(discount),
            type: couponData.type,
            code: couponData.code,
            fixDiscount: parseFloat(couponData.fixDiscount) || 0,
            checkLimit: couponData.checkLimit,
            priceLimit: couponData.priceLimit,
            isStackable: Boolean(eligibility.isSelling),
        });
    } catch (err) {
        console.error("❌ Error validating coupon:", err);
        return res.status(500).json({
            status: false,
            message: err?.message || "Invalid coupon code",
        });
    }
};

exports.getAvailableCoupons = async (req, res) => {
    try {
        const userId = req.user?.id || req.user?.userId || null;
        const coupons = await RetailOrderDao.getAvailableCouponsDao(userId);
        res.status(200).json({
            status: true,
            message: "Available coupons fetched successfully.",
            data: coupons,
        });
    } catch (err) {
        console.error("❌ Error fetching available coupons:", err);
        res.status(500).json({
            status: false,
            message: "Failed to fetch available coupons.",
        });
    }
};

// ─── ORDER CREATION ───────────────────────────────────────────────────────────

/**
 * POST /api/order/create-order
 * Creates a new order with a full DB transaction.
 */
exports.createOrder = asyncHandler(async (req, res) => {
    const userId = req.user.id;

    // ── 1. Validate request payload ──────────────────────────────────────────
    const { error, value } = createOrderSchema.validate(req.body, { abortEarly: false });
    if (error) {
        console.error("❌ [createOrder] Validation error:", error.details.map((d) => d.message));
        return res.status(400).json({
            status: false,
            message: "Validation failed: " + error.details.map((d) => d.message).join("; "),
            details: error.details.map((d) => d.message),
        });
    }

    const {
        cartId, isSubscription, subscriptionPackageId, addOnPackageIds, subscriptionPlan,
        paymentMethod, grandTotal, discountAmount, deliveryCharge,
        creditPaid, moneyPaid, isFinalizeImdt, checkoutDetails,
        checkoutSessionId, paymentId,
    } = value;

    const {
        deliveryMethod, title, fullName, phoneCode1, phone1, phoneCode2, phone2,
        buildingType, cityName, companycenterId, houseNo, street,
        buildingNo, buildingName, flatNumber, floorNumber, saveAs,
        centerId, scheduleType, deliveryDate, timeSlot,
        recurringDays, selectedDays, validityWeeks, validityPeriod, calculatedOrders,
        geoLatitude, geoLongitude, isCoupon, couponId, couponValue, couponType, couponCode, coupons,
    } = checkoutDetails;

    // Normalize coupon list (supports both legacy single coupon and stacked Selling voucher + free vouchers/promos)
    const rawCouponsArray = Array.isArray(coupons) ? coupons : [];
    const requestedCoupons = rawCouponsArray.length > 0
        ? rawCouponsArray.map((c) => ({
            couponId: c?.couponId ?? null,
            couponCode: c?.code ?? null,
            couponValue: parseFloat(c?.couponValue ?? c?.discount) || 0,
            couponType: c?.type || null,
            category: c?.category || null,
            isFreeDelivery: Boolean(c?.isFreeDelivery) || isFreeDeliveryCouponType(c?.type),
        }))
        : (isCoupon && (couponId || couponCode)
            ? [{
                couponId: couponId ?? null,
                couponCode: couponCode ?? null,
                couponValue: parseFloat(couponValue) || 0,
                couponType: couponType || null,
                category: null,
                isFreeDelivery: isFreeDeliveryCouponType(couponType),
            }]
            : []);
    const hasAppliedCoupons = Boolean(isCoupon || requestedCoupons.length > 0);

    const isSubscriptionOrder = Boolean(isSubscription && subscriptionPlan);
    const resolvedIsFinalizeImdt = isSubscriptionOrder
        ? 1
        : Number(isFinalizeImdt) === 1
          ? 1
          : 0;
    const subPackageId = Number(subscriptionPackageId || checkoutDetails?.subscriptionPackageId || 0);

    // Resolve active cartId if missing/0 (only for normal cart-based orders)
    let effectiveCartId = null;
    if (!isSubscriptionOrder) {
        effectiveCartId = cartId;
        if (!effectiveCartId) {
            const userCart = await cartDao.getCartByUserIdDao(userId);
            effectiveCartId = userCart?.id;
        }
        if (!effectiveCartId) {
            return res.status(400).json({
                status: false,
                message: "Active cart not found for user",
            });
        }
    } else if (!subPackageId || subPackageId <= 0) {
        return res.status(400).json({
            status: false,
            message: "Subscription package ID is required",
        });
    } else if (String(paymentMethod || "").trim().toLowerCase() === "cash") {
        return res.status(400).json({
            status: false,
            message: "Cash on delivery is not available for subscription orders",
        });
    }

    // In-flight concurrency lock to prevent duplicate order creation (Risk 3.A)
    const lockKey = isSubscriptionOrder
        ? `${userId}_sub_${subPackageId}`
        : `${userId}_${effectiveCartId}`;
    if (activeOrderLocks.has(lockKey)) {
        return res.status(429).json({
            status: false,
            message: "An order creation request is already in progress for this cart. Please wait.",
        });
    }
    activeOrderLocks.add(lockKey);

    const safeRespond = (statusCode, body) => {
        activeOrderLocks.delete(lockKey);
        return res.status(statusCode).json(body);
    };

    // Resolve user details fallback if empty (e.g. pickup flow)
    let resolvedTitle = title;
    let resolvedFullName = (fullName && fullName !== "Customer") ? fullName : null;
    let resolvedPhoneCode1 = phoneCode1 || "+94";
    let resolvedPhone1 = phone1;
    let profileBuyerType = null;

    try {
        const rawProfile = await customerDao.getAccountDetailsDao(userId);
        const userProfile = Array.isArray(rawProfile) ? rawProfile[0] : rawProfile;
        if (userProfile) {
            resolvedTitle = resolvedTitle || userProfile.title || "Mr";
            const profileFullName = `${userProfile.firstName || ""} ${userProfile.lastName || ""}`.trim() || userProfile.firstName || "";
            resolvedFullName = resolvedFullName || profileFullName;
            resolvedPhoneCode1 = resolvedPhoneCode1 || userProfile.phoneCode || "+94";
            resolvedPhone1 = resolvedPhone1 || userProfile.phoneNumber || req.user.phoneNumber || "";
            profileBuyerType = userProfile.buyerType || null;
        }
    } catch (e) {
        console.warn(" ⚠️ [createOrder] Profile lookup fallback failed:", e.message);
    }
    resolvedTitle = resolvedTitle || "Mr";
    resolvedFullName = resolvedFullName || "Customer";
    resolvedPhone1 = resolvedPhone1 || req.user.phoneNumber || "0000000000";

    let buyerType = profileBuyerType || null;
    let cartItems = [];
    let hasPackages = false;
    const isHomeDelivery = deliveryMethod === "home";
    let calculatedNormalItemsTotal = 0;
    let calculatedDiscountedItemsTotal = 0;
    let calculatedPackagesTotal = 0;
    let subscriptionWeeks = null;
    let subscriptionMainPackagePrice = null;
    let subscriptionSinglePackagePrice = null;

    if (isSubscriptionOrder) {
        // Direct subscription checkout: ignore any separate items in user's cart
        const subAvail = await ProductDao.checkAvailabilityDao([], [subPackageId]);
        if (subAvail?.packages?.[subPackageId] === false) {
            return safeRespond(409, {
                status: false,
                code: "ITEMS_UNAVAILABLE",
                message: "This subscription package is no longer available.",
                disabledCount: 0,
                invalidCount: 1,
            });
        }

        const pkgDetails = await ProductDao.getPackageDetailsByIdDao(subPackageId);
        if (!pkgDetails) {
            return safeRespond(404, {
                status: false,
                message: "Subscription package not found",
            });
        }

        const planId = String(subscriptionPlan.id || "").toLowerCase();
        let weeklyPrice = 0;
        let weeks = 52;
        if (planId === "12m") {
            weeklyPrice = Number(pkgDetails.annualPrice) || 0;
            weeks = 52;
        } else if (planId === "6m") {
            weeklyPrice = Number(pkgDetails.halfYearPrice) || 0;
            weeks = 26;
        } else if (planId === "3m") {
            weeklyPrice = Number(pkgDetails.quarterlyPrice) || 0;
            weeks = 12;
        }
        subscriptionWeeks = weeks;

        // Validate optional add-on packages linked to this main subscription package
        const requestedAddOnIds = [
            ...new Set(
                (Array.isArray(addOnPackageIds) ? addOnPackageIds : [])
                    .map((id) => Number(id))
                    .filter((id) => Number.isInteger(id) && id > 0),
            ),
        ];
        let addOnsWeeklyTotal = 0;
        const validatedAddOnItems = [];
        if (requestedAddOnIds.length > 0) {
            const addOnsMap = await ProductDao.getAddOnsForPackagesDao([subPackageId]);
            const allowedAddOns = new Map(
                (addOnsMap[subPackageId] || []).map((ao) => [Number(ao.id), ao]),
            );
            for (const addOnId of requestedAddOnIds) {
                const addOn = allowedAddOns.get(addOnId);
                if (!addOn) {
                    return safeRespond(409, {
                        status: false,
                        code: "ITEMS_UNAVAILABLE",
                        message: "One or more selected add-on packages are no longer available.",
                        disabledCount: 0,
                        invalidCount: 1,
                    });
                }
                addOnsWeeklyTotal += Math.round((Number(addOn.price) || 0) * 100) / 100;
                validatedAddOnItems.push({ packageId: addOnId, qty: 1, itemType: "package" });
            }
        }

        const combinedWeeklyPrice = Math.round((weeklyPrice + addOnsWeeklyTotal) * 100) / 100;
        subscriptionMainPackagePrice = Math.round(weeklyPrice * 100) / 100;
        subscriptionSinglePackagePrice = combinedWeeklyPrice;

        cartItems = [
            { packageId: subPackageId, qty: 1, itemType: "package" },
            ...validatedAddOnItems,
        ];
        hasPackages = true;
        calculatedPackagesTotal = Math.round(combinedWeeklyPrice * weeks * 100) / 100;
        calculatedNormalItemsTotal = calculatedPackagesTotal;
        calculatedDiscountedItemsTotal = calculatedPackagesTotal;
    } else {
        // ── 2. Verify cart ownership ──────────────────────────────────────────
        const cartBelongsToUser = await RetailOrderDao.validateCartDao(effectiveCartId, userId);
        if (!cartBelongsToUser) {
            // High-latency safety: Check if this user's cart was already converted to an order recently (e.g. earlier in-flight request succeeded and cleared cart)
            try {
                const recentOrder = await RetailOrderDao.getRecentOrderByUserDao(userId, 15);
                if (recentOrder) {

                    return safeRespond(200, {
                        status: true,
                        message: "Order was already placed successfully",
                        data: {
                            orderId: recentOrder.orderId,
                            processOrderId: recentOrder.processOrderId,
                            invoiceNumber: recentOrder.invoiceNumber,
                            total: recentOrder.total,
                        },
                    });
                }
            } catch (recentErr) {
                console.warn(" ⚠️ [createOrder] Error checking recent order fallback:", recentErr.message);
            }

            return safeRespond(403, {
                status: false,
                message: "Cart does not belong to the current user",
            });
        }

        // Buyer type (from DB, not client) – drives SMS date gap
        try {
            const cartRow = await cartDao.getCartByUserIdDao(userId);
            buyerType = cartRow?.buyerType || buyerType || null;
        } catch (e) {
            console.warn(" ⚠️ [createOrder] buyerType lookup failed:", e.message);
        }

        // ── 3. Check item availability ────────────────────────────────────────
        const availability = await RetailOrderDao.checkCartItemsAvailabilityDao(effectiveCartId);
        if (availability.hasUnavailableItems) {
            return safeRespond(409, {
                status: false,
                code: "ITEMS_UNAVAILABLE",
                message: "Some cart items are no longer available. Please review your cart.",
                disabledCount: availability.disabledCount,
                invalidCount: availability.invalidCount,
            });
        }

        // ── 4. Fetch cart items ───────────────────────────────────────────────
        cartItems = await RetailOrderDao.getCartItemsForOrderDao(effectiveCartId);
        if (!cartItems.length) {
            return safeRespond(400, {
                status: false,
                message: "Cart is empty",
            });
        }

        hasPackages = cartItems.some((i) => i.itemType === "package");

        // Recalculate item prices server-side (Risk 1.A)
        const [cartProducts, cartPackages] = await Promise.all([
            cartDao.getCartProductsDao(effectiveCartId),
            cartDao.getCartPackagesDao(effectiveCartId),
        ]);

        for (const p of cartProducts) {
            const pQty = parseFloat(p.quantity) || 0;
            const normPrice = Number(p.normalPrice || 0);
            const discPrice = (p.discountedPrice != null && p.discountedPrice !== "" && !isNaN(Number(p.discountedPrice)) && Number(p.discountedPrice) > 0 && Number(p.discountedPrice) < normPrice)
                ? Number(p.discountedPrice)
                : normPrice;
            const pUnit = (p.unit || p.unitType || "g").toLowerCase();
            const weightMultiplier = pUnit === "kg" ? pQty : pQty / 1000;
            calculatedNormalItemsTotal += Math.round(normPrice * weightMultiplier * 100) / 100;
            calculatedDiscountedItemsTotal += Math.round(discPrice * weightMultiplier * 100) / 100;
        }
        for (const pkg of cartPackages) {
            const pkgQty = parseFloat(pkg.quantity) || 0;
            const pkgPrice = parseFloat(pkg.price) || 0;
            const pkgSubtotal = Math.round(pkgPrice * pkgQty * 100) / 100;
            calculatedNormalItemsTotal += pkgSubtotal;
            calculatedDiscountedItemsTotal += pkgSubtotal;
            calculatedPackagesTotal += pkgSubtotal;
        }
    }

    const isFreeDeliveryCoupon = Boolean(
        hasAppliedCoupons && (
            requestedCoupons.some((c) => c.isFreeDelivery || isFreeDeliveryCouponType(c.couponType)) ||
            (requestedCoupons.length === 0 && isFreeDeliveryCouponType(couponType))
        )
    );
    const summedRequestedCouponValue = requestedCoupons.length > 0
        ? parseFloat(
            requestedCoupons
                .reduce((sum, c) => {
                    const freeDel = c.isFreeDelivery || isFreeDeliveryCouponType(c.couponType);
                    return sum + (freeDel ? 0 : (parseFloat(c.couponValue) || 0));
                }, 0)
                .toFixed(2),
        )
        : (isFreeDeliveryCoupon ? 0 : (parseFloat(couponValue) || 0));
    const finalCouponValue = summedRequestedCouponValue;
    const finalDeliveryCharge = (isSubscriptionOrder || isFreeDeliveryCoupon)
        ? 0
        : (isHomeDelivery ? (parseFloat(deliveryCharge) || 0) : 0);

    const clientProvidedDiscount = parseFloat(discountAmount) || 0;
    const clientGrandTotal = parseFloat(grandTotal) || 0;

    const finalProductDiscount = Math.max(0, parseFloat((calculatedNormalItemsTotal - calculatedDiscountedItemsTotal).toFixed(2)));
    const effectiveProductDiscount = clientProvidedDiscount > 0 ? clientProvidedDiscount : finalProductDiscount;
    const finalDiscount = Math.min(effectiveProductDiscount + finalCouponValue, calculatedNormalItemsTotal);

    const expectedDiscountedGrandTotal = Math.max(0, parseFloat((calculatedDiscountedItemsTotal + finalDeliveryCharge - finalCouponValue).toFixed(2)));
    const expectedNormalMinusDiscountGrandTotal = Math.max(0, parseFloat((calculatedNormalItemsTotal + finalDeliveryCharge - finalDiscount).toFixed(2)));
    const expectedNormalGrandTotal = Math.max(0, parseFloat((calculatedNormalItemsTotal + finalDeliveryCharge - finalCouponValue).toFixed(2)));

    let calculatedGrandTotal = clientGrandTotal;
    let isMatch = false;

    if (Math.abs(clientGrandTotal - expectedDiscountedGrandTotal) <= 1.0) {
        isMatch = true;
        calculatedGrandTotal = expectedDiscountedGrandTotal;
    } else if (Math.abs(clientGrandTotal - expectedNormalMinusDiscountGrandTotal) <= 1.0) {
        isMatch = true;
        calculatedGrandTotal = expectedNormalMinusDiscountGrandTotal;
    } else if (Math.abs(clientGrandTotal - expectedNormalGrandTotal) <= 1.0) {
        isMatch = true;
        calculatedGrandTotal = expectedNormalGrandTotal;
    }

    // Verify grandTotal from client against server-calculated grandTotal
    if (!isMatch) {
        console.warn(`⚠️ [createOrder] Price manipulation detected for user ${userId}. Client: ${grandTotal}, Expected Discounted: ${expectedDiscountedGrandTotal}, Expected Normal-Discount: ${expectedNormalMinusDiscountGrandTotal}`);
        return safeRespond(400, {
            status: false,
            code: "ORDER_TOTAL_MISMATCH",
            message: `Order total mismatch. Expected Rs. ${expectedDiscountedGrandTotal.toFixed(2)}, but received Rs. ${Number(grandTotal).toFixed(2)}.`,
            expectedTotal: expectedDiscountedGrandTotal,
            clientTotal: Number(grandTotal),
        });
    }

    // ── Risk 4-C: Server-side payment verification ────────────────────────────
    // For card orders: verify payment status directly with the gateway.
    // Never trust isPaid=1 from the client — a malicious actor could send it
    // without completing the actual payment (deep-link hijacking).
    // For cash/credit orders: use the client-supplied value as before (no gateway).
    const isCardPayment = String(paymentMethod || "").toLowerCase() === "card";
    let serverVerifiedIsPaid = 0;

    // Verify user credit balance if paying with credit
    const requestedCredit = parseFloat(creditPaid) || 0;
    if (requestedCredit > 0) {
        const userProfile = await customerDao.getCustomerProfileDao(userId);
        const availableCredit = parseFloat(userProfile?.[0]?.creditBalance || 0);
        if (requestedCredit > availableCredit + 0.01) {
            return safeRespond(400, {
                status: false,
                message: `Insufficient credit balance. Available: Rs. ${availableCredit.toFixed(2)}, requested: Rs. ${requestedCredit.toFixed(2)}.`,
            });
        }
    }

    // Never apply more credit than the order total
    const effectiveCredit = Math.min(requestedCredit, calculatedGrandTotal);

    // Expected card money amount (order total minus wallet credit applied)
    const expectedCardAmount = Math.max(0, calculatedGrandTotal - effectiveCredit);

    // Whole order covered by wallet credit (server-verified balance, no gateway needed)
    const isFullyPaidByCredit =
        effectiveCredit > 0 && effectiveCredit >= calculatedGrandTotal - 0.01;

    // Determine effective payment/checkout identifier
    const effectivePaymentId = paymentId || (typeof checkoutSessionId === "string" && checkoutSessionId.startsWith("pay_") ? checkoutSessionId : null);
    const effectiveCheckoutId = (typeof checkoutSessionId === "string" && !checkoutSessionId.startsWith("pay_")) ? checkoutSessionId : null;

    if (isFullyPaidByCredit) {
        serverVerifiedIsPaid = 1;
    } else if (isCardPayment && effectivePaymentId) {
        // Direct saved card 1-click charge verification
        try {
            const strategy = paymentGatewayFactory.getGateway("payments_lk");
            const { isCompleted, payment } = await strategy.verifyPayment(effectivePaymentId);
            if (isCompleted) {
                const paidAmountCents = payment?.amountCents || 0;
                const paidAmountLkr = paidAmountCents / 100;
                if (
                    Math.abs(paidAmountLkr - expectedCardAmount) <= 1.0 ||
                    Math.abs(paidAmountLkr - calculatedGrandTotal) <= 1.0
                ) {
                    serverVerifiedIsPaid = 1;
                    console.log(`✅ [createOrder] Verified saved card payment ${effectivePaymentId} for user ${userId}: Rs. ${paidAmountLkr}`);
                } else {
                    console.warn(
                        `⚠️ [createOrder] Payment amount mismatch for user ${userId}: ` +
                        `gateway=${paidAmountLkr}, expectedCard=${expectedCardAmount}, order=${calculatedGrandTotal}. Setting isPaid=0.`
                    );
                }
            } else {
                console.warn(`⚠️ [createOrder] Gateway reports payment NOT completed for paymentId ${effectivePaymentId}.`);
            }
        } catch (verifyErr) {
            console.warn("⚠️ [createOrder] Direct payment verification failed:", verifyErr.message);
            serverVerifiedIsPaid = 0;
        }
    } else if (isCardPayment && effectiveCheckoutId) {
        try {
            const strategy = paymentGatewayFactory.getGateway("payments_lk");
            const { isCompleted, checkout } = await strategy.verifyAndSyncCheckout(
                effectiveCheckoutId,
                userId,
            );
            if (isCompleted) {
                // Double-check: gateway-reported amount must match the expected card amount
                // (or full grand total if no credit was applied) with Rs. 1 tolerance
                const paidAmountCents = checkout?.payment?.amountCents || 0;
                const paidAmountLkr = paidAmountCents / 100;
                if (
                    Math.abs(paidAmountLkr - expectedCardAmount) <= 1.0 ||
                    Math.abs(paidAmountLkr - calculatedGrandTotal) <= 1.0
                ) {
                    serverVerifiedIsPaid = 1;
                } else {
                    console.warn(
                        `⚠️ [createOrder] Gateway amount mismatch for user ${userId}: ` +
                        `gateway=${paidAmountLkr}, expectedCard=${expectedCardAmount}, order=${calculatedGrandTotal}. Setting isPaid=0.`,
                    );
                }
            } else {
                console.warn(
                    `⚠️ [createOrder] Gateway reports payment NOT completed for user ${userId}, ` +
                    `checkoutSessionId=${effectiveCheckoutId}. Order will be created as unpaid.`,
                );
            }
        } catch (verifyErr) {
            // Non-fatal: if the gateway is unreachable, create the order as unpaid.
            // The webhook/reconcile job will update isPaid once the gateway confirms.
            console.warn(
                "⚠️ [createOrder] Gateway verification failed (non-fatal, isPaid=0):",
                verifyErr.message,
            );
            serverVerifiedIsPaid = 0;
        }
    } else if (isCardPayment && !checkoutSessionId && !paymentId && Number(req.body.isPaid) === 1) {
        // Direct card charge (already charged server-side)
        serverVerifiedIsPaid = 1;
    } else if (!isCardPayment) {
        serverVerifiedIsPaid = 0; // cash is never paid up front; full credit is handled above
    }

    // Normalize schedule fields
    let normScheduleType = "One Time";
    if (isSubscriptionOrder) {
        normScheduleType = "Once a Week";
    } else if (scheduleType === "Once a Week" || scheduleType === "Twice a Week") {
        normScheduleType = scheduleType;
    } else if (scheduleType === "One Time" || scheduleType === "One Time Order") {
        normScheduleType = "One Time";
    }

    const effRecurringDays = selectedDays || recurringDays || [];
    const effValidityPeriod = isSubscriptionOrder
        ? subscriptionWeeks
        : (validityPeriod || validityWeeks || 4);

    const parseScheduleDate = (rawDate) => {
        if (!rawDate) return null;
        if (rawDate instanceof Date) return rawDate;

        const m = String(rawDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));

        const parsed = new Date(rawDate);
        return isNaN(parsed.getTime()) ? null : parsed;
    };

    // ── Auto-confirm rule (EPSD) ──────────────────────────────────────────────
    // processorders.isConfirmed = 1 when:
    //   (ala carte only  OR  package with isFinalizeImdt = 1)
    //   AND the schedule date is the Earliest Possible Schedule Date (EPSD)
    const padN = (n) => (n < 10 ? `0${n}` : `${n}`);
    const toDateStr = (d) => {
        if (!d) return null;
        const dt = d instanceof Date ? d : new Date(d);
        return isNaN(dt.getTime())
            ? null
            : `${dt.getFullYear()}-${padN(dt.getMonth() + 1)}-${padN(dt.getDate())}`;
    };

    let earliestDateObj = checkoutDetails?.earliestDeliveryDate
        ? parseScheduleDate(checkoutDetails.earliestDeliveryDate)
        : null;
    if (!earliestDateObj) {
        const nowColombo = dayjs().tz(TZ);
        const isWholesaleBuyer = String(buyerType || "").toLowerCase().includes("wholesale");
        const isAfterCutoff = nowColombo.hour() >= 18;
        const baseGapDays = isWholesaleBuyer || !hasPackages ? 2 : 3;
        const extraGapDays = isAfterCutoff ? baseGapDays + 1 : baseGapDays;
        earliestDateObj = new Date(
            nowColombo.year(),
            nowColombo.month(),
            nowColombo.date() + extraGapDays,
        );
    }
    const earliestDateStr = toDateStr(earliestDateObj);

    // ala carte only OR package + isFinalizeImdt = 1 OR subscription order (on EPSD)
    const isAutoConfirmType = !hasPackages || resolvedIsFinalizeImdt === 1 || isSubscriptionOrder;

    // Mirrors client: no EPSD available / package unavailable on EPSD
    const isEarliestBlocked =
        checkoutDetails?.earliestDeliveryDate === null ||
        Boolean(checkoutDetails?.hasPackageUnavailableOnEarliest);

    const shouldAutoConfirm = (scheduleDate) => {
        if (!isAutoConfirmType || isEarliestBlocked) return 0;
        const s = toDateStr(scheduleDate);
        return s && earliestDateStr && s <= earliestDateStr ? 1 : 0;
    };

    // ── 5. Begin transaction ──────────────────────────────────────────────────
    const db = require("../startup/database");

    db.collectionofficer.getConnection((connErr, connection) => {
        if (connErr) {
            return safeRespond(500, {
                status: false,
                message: "Database connection error",
            });
        }

        connection.beginTransaction(async (txErr) => {
            if (txErr) {
                connection.release();
                return safeRespond(500, {
                    status: false,
                    message: "Transaction error",
                });
            }

            try {
                // ── 5.0. Validate and lock all applied coupon(s) ───────────────
                let resolvedCouponId = null;
                let resolvedCouponIds = [];
                let resolvedCouponType = couponType || null;
                let resolvedCouponCategory = null;
                let hasVoucherCategoryCoupon = false;
                let resolvedCouponValue = finalCouponValue;
                let resolvedAnyFreeDelivery = isFreeDeliveryCoupon;
                if (hasAppliedCoupons && requestedCoupons.length > 0) {
                    const seenCouponIds = new Set();
                    let resolvedFirstIsSelling = false;
                    const fmt = (n) =>
                        Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                    let serverCouponValueCents = 0;
                    let remainingOrderCents = Math.round(calculatedDiscountedItemsTotal * 100);
                    let remainingPackageCents = Math.round(calculatedPackagesTotal * 100);

                    for (let idx = 0; idx < requestedCoupons.length; idx++) {
                        const reqCoupon = requestedCoupons[idx];
                        const couponRow = await RetailOrderDao.getCouponForUpdateWithTransactionDao(connection, {
                            couponId: reqCoupon.couponId,
                            couponCode: reqCoupon.couponCode,
                        });
                        if (!couponRow) {
                            const couponErr = new Error("Invalid or unavailable coupon.");
                            couponErr.code = "COUPON_INVALID";
                            throw couponErr;
                        }

                        if (seenCouponIds.has(couponRow.id)) {
                            const couponErr = new Error("Duplicate coupon cannot be applied more than once.");
                            couponErr.code = "COUPON_INVALID";
                            throw couponErr;
                        }
                        seenCouponIds.add(couponRow.id);

                        const rowCategoryLower = String(couponRow.category || "").trim().toLowerCase();
                        const isRowSelling = rowCategoryLower === "selling";

                        // Stacking rule: multiple coupons are allowed ONLY when the first coupon is a Selling voucher
                        if (idx > 0) {
                            if (!resolvedFirstIsSelling) {
                                const couponErr = new Error(
                                    "Additional vouchers or coupons can only be added after applying a Selling voucher first.",
                                );
                                couponErr.code = "COUPON_INVALID";
                                throw couponErr;
                            }
                        } else {
                            resolvedFirstIsSelling = isRowSelling;
                        }

                        const alreadyUsed = await RetailOrderDao.hasUserUsedCouponWithTransactionDao(
                            connection,
                            userId,
                            couponRow.id,
                        );
                        const couponCheck = validateCouponEligibility(couponRow, {
                            deliveryMethod,
                            currentDate: new Date(),
                            alreadyUsed,
                        });
                        if (!couponCheck.ok) {
                            const couponErr = new Error(couponCheck.message);
                            couponErr.code = "COUPON_INVALID";
                            throw couponErr;
                        }

                        const packageOnlyCoupon = isPackageOnlyCoupon(couponRow.applicatedTo);
                        if (packageOnlyCoupon && !hasPackages) {
                            const couponErr = new Error("Valid only for orders containing at least one package.");
                            couponErr.code = "COUPON_INVALID";
                            throw couponErr;
                        }

                        const applicableLimitBase = packageOnlyCoupon
                            ? calculatedPackagesTotal
                            : calculatedDiscountedItemsTotal;

                        if (
                            couponRow.checkLimit === 1 &&
                            couponRow.priceLimit != null &&
                            applicableLimitBase + 0.01 < Number(couponRow.priceLimit)
                        ) {
                            const couponErr = new Error(
                                packageOnlyCoupon
                                    ? `This coupon is valid only for packages in your order. A minimum package total of Rs. ${fmt(couponRow.priceLimit)} is required.`
                                    : `This coupon is valid for minimum purchase of Rs. ${fmt(couponRow.priceLimit)}`,
                            );
                            couponErr.code = "COUPON_INVALID";
                            throw couponErr;
                        }

                        if (couponCheck.isFreeDeliveryCoupon) {
                            resolvedAnyFreeDelivery = true;
                        } else if (couponRow.type === "Percentage") {
                            const pctVal = (applicableLimitBase * (Number(couponRow.percentage) || 0)) / 100;
                            const pctCents = Math.round(pctVal * 100);
                            serverCouponValueCents += pctCents;
                            remainingOrderCents = Math.max(0, remainingOrderCents - pctCents);
                            if (packageOnlyCoupon) {
                                remainingPackageCents = Math.max(0, remainingPackageCents - pctCents);
                            }
                        } else if (couponRow.type === "Fixed Amount") {
                            const rawFix = parseFloat(couponRow.fixDiscount) || 0;
                            const rawFixCents = Math.round(rawFix * 100);
                            const applicableRemainingCents = packageOnlyCoupon
                                ? Math.min(remainingPackageCents, remainingOrderCents)
                                : remainingOrderCents;
                            const label = couponCheck.isVoucher ? "voucher" : "coupon";
                            if (rawFixCents >= applicableRemainingCents) {
                                const couponErr = new Error(
                                    packageOnlyCoupon
                                        ? `Package total must be greater than the ${label} value.`
                                        : `Order total must be greater than the ${label} value.`,
                                );
                                couponErr.code = "COUPON_INVALID";
                                throw couponErr;
                            }
                            serverCouponValueCents += rawFixCents;
                            remainingOrderCents = Math.max(0, remainingOrderCents - rawFixCents);
                            if (packageOnlyCoupon) {
                                remainingPackageCents = Math.max(0, remainingPackageCents - rawFixCents);
                            }
                        }

                        resolvedCouponIds.push(couponRow.id);
                        if (rowCategoryLower === "vouchers") {
                            hasVoucherCategoryCoupon = true;
                        }
                        if (idx === 0) {
                            resolvedCouponId = couponRow.id;
                            resolvedCouponType = couponRow.type || reqCoupon.couponType || couponType || null;
                            resolvedCouponCategory = couponRow.category || "Promos";
                        }

                        // Claim voucher slot upfront while holding the FOR UPDATE row lock
                        const shouldIncrementCount =
                            ["vouchers", "giveaway"].includes(rowCategoryLower) ||
                            (rowCategoryLower === "selling" && (Number(couponRow.allowCount) || 0) > 0);
                        if (shouldIncrementCount) {
                            const incRes = await RetailOrderDao.incrementCouponUsedCountWithTransactionDao(
                                connection,
                                couponRow.id,
                            );
                            if (!incRes || incRes.affectedRows !== 1) {
                                const couponErr = new Error("The coupon has already reached its maximum number of uses.");
                                couponErr.code = "COUPON_INVALID";
                                throw couponErr;
                            }
                        }
                    }

                    // Keep summed coupon value synced to validated coupons (capped cleanly to prevent drift)
                    if (serverCouponValueCents > 0) {
                        const serverTotal = parseFloat((serverCouponValueCents / 100).toFixed(2));
                        if (Math.abs(serverTotal - finalCouponValue) <= 1.0) {
                            resolvedCouponValue = finalCouponValue;
                        } else {
                            resolvedCouponValue = serverTotal;
                        }
                    } else if (resolvedAnyFreeDelivery) {
                        resolvedCouponValue = 0;
                    }
                }

                // ── 5a. Create order ──────────────────────────────────────────
                const orderId = await RetailOrderDao.createOrderWithTransactionDao(connection, {
                    userId,
                    ordType: isSubscriptionOrder ? "Subscription" : "Regular",
                    delivaryMethod: deliveryMethod,
                    centerId: centerId || null,
                    buildingType: buildingType || null,
                    title: resolvedTitle,
                    fullName: resolvedFullName,
                    phonecode1: resolvedPhoneCode1,
                    phone1: resolvedPhone1,
                    phonecode2: phoneCode2 || null,
                    phone2: phone2 || null,
                    isCoupon: hasAppliedCoupons,
                    couponId: resolvedCouponId,
                    couponValue: resolvedCouponValue,
                    couponType: resolvedCouponType,
                    total: parseFloat(calculatedNormalItemsTotal.toFixed(2)),
                    fullTotal: calculatedGrandTotal,
                    discount: effectiveProductDiscount,
                    deliveryCharge: finalDeliveryCharge,
                    sheduleType: normScheduleType,
                    validityPeriod: effValidityPeriod,
                    selectedDays: effRecurringDays,
                    sheduleTime: timeSlot || null,
                    isPackage: hasPackages ? 1 : 0,
                    isFinalizeImdt: resolvedIsFinalizeImdt,
                    latitude: geoLatitude || null,
                    longitude: geoLongitude || null,
                    companycenterId: companycenterId || null,
                });

                // ── 5b. Insert delivery address (home only) ───────────────────
                if (isHomeDelivery && buildingType) {
                    const addrData = {
                        houseNo: houseNo || null,
                        streetName: street || null,
                        city: cityName || null,
                        saveAs: saveAs || null,
                        buildingNo: buildingNo || null,
                        buildingName: buildingName || null,
                        unitNo: flatNumber || null,
                        floorNo: floorNumber || null,
                    };
                    await RetailOrderDao.createOrderAddressWithTransactionDao(
                        connection, orderId, addrData, buildingType
                    );
                }

                // ── 5c. Create process order(s) ───────────────────────────────
                let primaryProcessOrderId = null;
                let primaryInvNo = null;
                let primaryScheduledDate = null;
                const createdProcessOrders = [];

                // Financial fields for 1st processorder (subscriptions store only the selected single package price)
                const processOrderBaseTotal =
                    isSubscriptionOrder && subscriptionSinglePackagePrice !== null
                        ? subscriptionSinglePackagePrice
                        : calculatedGrandTotal;
                const firstOrderFinancials = {
                    isCoupon: hasAppliedCoupons ? 1 : 0,
                    couponId: hasAppliedCoupons ? resolvedCouponId : null,
                    couponType: hasAppliedCoupons ? resolvedCouponType || null : null,
                    couponValue: resolvedCouponValue,
                    total:
                        isSubscriptionOrder && subscriptionSinglePackagePrice !== null
                            ? subscriptionSinglePackagePrice
                            : parseFloat((calculatedGrandTotal + effectiveProductDiscount).toFixed(2)),
                    fullTotal: processOrderBaseTotal,
                    discount: effectiveProductDiscount,
                    deliveryCharge: finalDeliveryCharge,
                };

                const isDateOnEpsd = (scheduleDate) =>
                    !isEarliestBlocked &&
                    Boolean(
                        earliestDateStr &&
                        scheduleDate &&
                        toDateStr(scheduleDate) === earliestDateStr,
                    );

                const isRecurring = normScheduleType === "Once a Week" || normScheduleType === "Twice a Week";

                if (isRecurring) {
                    // Generate all recurring/subscription schedule dates authoritatively on the backend
                    // (strictly numWeeks occurrences per selected weekday so e.g. 12 weeks = 12 orders, never 13)
                    const DAY_MAP = { Mo: 1, Tu: 2, We: 3, Th: 4, Fr: 5, Sa: 6, Su: 0 };

                    let baseMinDate = null;
                    if (checkoutDetails?.earliestDeliveryDate) {
                        baseMinDate = parseScheduleDate(checkoutDetails.earliestDeliveryDate);
                    }
                    if (!baseMinDate) {
                        const nowColombo = dayjs().tz(TZ);
                        const isWholesaleBuyer = String(buyerType || "").toLowerCase().includes("wholesale");
                        const isAfterCutoff = nowColombo.hour() >= 18;
                        const baseGapDays = isWholesaleBuyer || !hasPackages ? 2 : 3;
                        const extraGapDays = isAfterCutoff ? baseGapDays + 1 : baseGapDays;
                        baseMinDate = new Date(
                            nowColombo.year(),
                            nowColombo.month(),
                            nowColombo.date() + extraGapDays,
                        );
                    }
                    baseMinDate.setHours(0, 0, 0, 0);

                    let parsedDays = effRecurringDays;
                    if (typeof parsedDays === "string") {
                        try {
                            parsedDays = JSON.parse(parsedDays);
                        } catch {
                            parsedDays = parsedDays.split(",").map((s) => s.trim()).filter(Boolean);
                        }
                    }

                    const fallbackDays = normScheduleType === "Twice a Week" ? ["Tu", "Sa"] : ["Tu"];
                    const rawDaysList = Array.isArray(parsedDays) && parsedDays.length > 0
                        ? parsedDays
                        : fallbackDays;
                    const maxDaysPerWeek = normScheduleType === "Twice a Week" ? 2 : 1;
                    const uniqueDays = [...new Set(rawDaysList)].slice(0, maxDaysPerWeek);

                    const numWeeks = Math.max(
                        1,
                        isSubscriptionOrder
                            ? (parseInt(subscriptionWeeks, 10) || 12)
                            : (parseInt(effValidityPeriod, 10) || 4),
                    );

                    const targetDates = [];
                    uniqueDays.forEach((dayCode) => {
                        const targetDay = DAY_MAP[dayCode] !== undefined ? DAY_MAP[dayCode] : 2;
                        const firstDate = new Date(baseMinDate);
                        while (firstDate.getDay() !== targetDay) {
                            firstDate.setDate(firstDate.getDate() + 1);
                        }
                        for (let w = 0; w < numWeeks; w++) {
                            const nextDate = new Date(firstDate);
                            nextDate.setDate(firstDate.getDate() + w * 7);
                            targetDates.push(nextDate);
                        }
                    });

                    // Create ONLY the first order's processorders record; skip QR code if 1st schedule date != EPSD
                    targetDates.sort((a, b) => a.getTime() - b.getTime());
                    const allScheduleDateStrings = targetDates.map((d) => toDateStr(d));
                    const totalOrderCount = targetDates.length;
                    const firstScheduleDate = targetDates[0];
                    const lastScheduleDate = targetDates[targetDates.length - 1];
                    const firstIsConfirmed = shouldAutoConfirm(firstScheduleDate);
                    const remainingOrderCount =
                        firstIsConfirmed === 1
                            ? Math.max(0, totalOrderCount - 1)
                            : totalOrderCount;

                    const clientIsPaid = serverVerifiedIsPaid;
                    const rowCreditPaid =
                        isSubscriptionOrder && subscriptionSinglePackagePrice !== null
                            ? parseFloat(Math.min(effectiveCredit, processOrderBaseTotal).toFixed(2))
                            : effectiveCredit;
                    const rowMoneyPaid = clientIsPaid === 1
                        ? Math.max(0, parseFloat((processOrderBaseTotal - rowCreditPaid).toFixed(2)))
                        : 0;
                    const rowAmount = clientIsPaid === 1 ? processOrderBaseTotal : 0;
                    const proc = await RetailOrderDao.createProcessOrderWithTransactionDao(connection, {
                        orderId,
                        paymentMethod: paymentMethod || "Card",
                        isPaid: clientIsPaid,
                        amount: rowAmount,
                        creditPaid: rowCreditPaid,
                        moneyPaid: rowMoneyPaid,
                        status: "Ordered",
                        sheduleDate: firstScheduleDate,
                        isConfirmed: firstIsConfirmed,
                        skipQrCode: !isDateOnEpsd(firstScheduleDate),
                        ...firstOrderFinancials,
                    });

                    createdProcessOrders.push(proc);
                    primaryProcessOrderId = proc.insertId;
                    primaryInvNo = proc.invNo;
                    primaryScheduledDate = firstScheduleDate;

                    // ── 5d. Save order items for the 1st process order ───────
                    await RetailOrderDao.saveOrderItemsWithTransactionDao(
                        connection, orderId, proc.insertId, cartItems
                    );

                    // ── 5d-2. Insert 1 row into ordersubcriptions ─────────────
                    const subUsedAllocated = isSubscriptionOrder
                        ? (firstIsConfirmed === 1 && subscriptionSinglePackagePrice !== null
                            ? Math.max(0, parseFloat((calculatedGrandTotal - subscriptionSinglePackagePrice).toFixed(2)))
                            : calculatedGrandTotal)
                        : null;

                    await RetailOrderDao.createOrderSubscriptionWithTransactionDao(connection, {
                        orderId,
                        lastSheduleDate: lastScheduleDate,
                        allSheduleDates: allScheduleDateStrings,
                        allocatedAmount: isSubscriptionOrder ? calculatedGrandTotal : null,
                        usedallocated: subUsedAllocated,
                        packPrice:
                            isSubscriptionOrder && subscriptionMainPackagePrice !== null
                                ? subscriptionMainPackagePrice
                                : null,
                        allPackPrice:
                            isSubscriptionOrder && subscriptionSinglePackagePrice !== null
                                ? subscriptionSinglePackagePrice
                                : null,
                        ordCount: totalOrderCount,
                        remainOrdCount: remainingOrderCount,
                        grpStatus: "Active",
                    });
                } else {
                    // One Time: 1 process order row
                    let targetDate = parseScheduleDate(deliveryDate);
                    if (!targetDate && Array.isArray(calculatedOrders) && calculatedOrders.length > 0) {
                        targetDate = parseScheduleDate(calculatedOrders[0]?.date || calculatedOrders[0]?.dateStr);
                    }

                    //use serverVerifiedIsPaid (gateway-verified) instead of raw client claim
                    const clientIsPaid = serverVerifiedIsPaid;
                    const oneTimeMoneyPaid = clientIsPaid === 1 ? Math.max(0, calculatedGrandTotal - effectiveCredit) : 0;
                    const oneTimeAmount = clientIsPaid === 1 ? calculatedGrandTotal : 0;

                    const proc = await RetailOrderDao.createProcessOrderWithTransactionDao(connection, {
                        orderId,
                        paymentMethod,
                        isPaid: clientIsPaid,
                        amount: oneTimeAmount,
                        creditPaid: effectiveCredit,
                        moneyPaid: oneTimeMoneyPaid,
                        status: "Ordered",
                        sheduleDate: targetDate,
                        isConfirmed: shouldAutoConfirm(targetDate), // <-- EPSD auto-confirm
                        skipQrCode: !isDateOnEpsd(targetDate),
                        ...firstOrderFinancials,
                    });
                    createdProcessOrders.push(proc);
                    primaryProcessOrderId = proc.insertId;
                    primaryInvNo = proc.invNo;
                    primaryScheduledDate = targetDate;

                    // ── 5d. Save all order items ──────────────────────────────
                    await RetailOrderDao.saveOrderItemsWithTransactionDao(
                        connection, orderId, primaryProcessOrderId, cartItems
                    );
                }

                // ── 5d-3. Record all applied coupon IDs in ordercoupon table ─
                if (primaryProcessOrderId && resolvedCouponIds.length > 0) {
                    await RetailOrderDao.saveOrderCouponsWithTransactionDao(
                        connection,
                        primaryProcessOrderId,
                        resolvedCouponIds,
                    );
                }

                // ── 5e. Deduct credit balance from marketplaceusers if used ────
                if (effectiveCredit > 0) {
                    await RetailOrderDao.deductUserCreditBalanceWithTransactionDao(
                        connection,
                        userId,
                        effectiveCredit
                    );

                }

                // ── 5f. Commit ────────────────────────────────────────────────
                connection.commit((commitErr) => {
                    if (commitErr) {
                        return connection.rollback(() => {
                            connection.release();
                            safeRespond(500, { status: false, message: "Commit failed" });
                        });
                    }

                    connection.release();

                    // ── Clear cart (best-effort, after commit; skip for direct subscriptions) ──
                    if (!isSubscriptionOrder && effectiveCartId) {
                        RetailOrderDao.clearCartAfterOrderDao(effectiveCartId).catch((clearErr) => {
                            console.error("❌ [createOrder] Cart clear failed (non-fatal):", clearErr);
                        });
                    }

                    // ── Refresh marketplaceusers.creditLimit (best-effort, after commit) ──
                    RetailOrderDao.recalculateAndPersistCreditLimitDao(userId).catch((limitErr) => {
                        console.error("❌ [createOrder] creditLimit recalculation failed (non-fatal):", limitErr);
                    });

                    // ── ShoutOUT SMS Dispatch (best-effort, after commit) ──
                    (async () => {
                        try {
                            // reuses toDateStr + earliestDateStr defined above
                            const scheduledDateStr = toDateStr(primaryScheduledDate);
                            const isType1 = Boolean(
                                scheduledDateStr && earliestDateStr && scheduledDateStr <= earliestDateStr
                            );

                            // Package + isFinalizeImdt = 0 -> review/accept flow (no EPSD check)
                            const isPackagePayToConfirmFlow = !resolvedIsFinalizeImdt && hasPackages;

                            // A la carte only OR package with isFinalizeImdt = 1
                            const isAlaCarteOrFinalizedPackage = !hasPackages || resolvedIsFinalizeImdt === 1;

                            console.log(
                                `[createOrder SMS] scheduled: ${scheduledDateStr}, earliest: ${earliestDateStr}, isType1: ${isType1}, isFinalizeImdt: ${resolvedIsFinalizeImdt}, hasPackages: ${hasPackages}, packageFlow: ${isPackagePayToConfirmFlow}, alaCarteOrFinalized: ${isAlaCarteOrFinalizedPackage}, fullCredit: ${isFullyPaidByCredit}`
                            );

                            if (isPackagePayToConfirmFlow) {
                                // Shows delivery - 2 (18 -> 16)
                                await orderSmsService.sendOrderPlacedPayToConfirmSms({
                                    userId,
                                    phone: resolvedPhone1,
                                    deliveryDate: scheduledDateStr,
                                });
                            } else if (isType1) {
                                // Delivery on earliest date
                                await orderSmsService.sendOrderConfirmedSms({
                                    userId,
                                    phone: resolvedPhone1,
                                    invNo: primaryInvNo,
                                });
                            } else if (isAlaCarteOrFinalizedPackage && isFullyPaidByCredit) {
                                // Delivery after EPSD, a la carte / finalized package, fully paid with credit
                                // Shows delivery - 2 (scheduled date minus 2 days)
                                await orderSmsService.sendOrderPlacedAfterEpsdCreditSms({
                                    userId,
                                    phone: resolvedPhone1,
                                    deliveryDate: scheduledDateStr,
                                    buyerType,
                                    isAlaCarteOnly: !hasPackages,
                                });
                            } else {
                                // Delivery after earliest date (shows delivery - 2 for retail alacarte, delivery - 2 for wholesale)
                                const isCard = String(paymentMethod).toLowerCase() === "card";
                                await orderSmsService.sendOrderPlacedAfterEpsdSms({
                                    userId,
                                    phone: resolvedPhone1,
                                    deliveryDate: scheduledDateStr,
                                    isCardPayment: isCard,
                                    buyerType,
                                    isAlaCarteOnly: !hasPackages,
                                });
                            }
                        } catch (smsErr) {
                            console.error("❌ [createOrder] ShoutOUT SMS dispatch error (non-fatal):", smsErr.message);
                        }
                    })();

                    // ── Giveaway Voucher Email Dispatch (best-effort, after commit) ──
                    console.log(
                        `🎁 [createOrder Giveaway] Check: orderId=${orderId}, isCoupon=${Boolean(hasAppliedCoupons)}, ` +
                        `couponId=${resolvedCouponId || "none"}, couponCode=${couponCode || "none"}, ` +
                        `resolvedCategory=${resolvedCouponCategory || "none"}, hasVoucher=${hasVoucherCategoryCoupon}`
                    );
                    if (
                        hasAppliedCoupons &&
                        (String(resolvedCouponCategory || "").toLowerCase() === "vouchers" || hasVoucherCategoryCoupon)
                    ) {
                        (async () => {
                            try {
                                const rawVouchers = await RetailOrderDao.getAvailableGiveawayVouchersDao();
                                const nowColombo = dayjs().tz(TZ);
                                const availableVouchers = (Array.isArray(rawVouchers) ? rawVouchers : []).filter((v) => {
                                    const st = String(v.status || "").trim().toLowerCase();
                                    if (st !== "enabled" && st !== "active") return false;
                                    const start = toColombo(v.startDate)?.startOf("day") || null;
                                    const end = toColombo(v.endDate)?.endOf("day") || null;
                                    if (start && nowColombo.isBefore(start)) return false;
                                    if (end && nowColombo.isAfter(end)) return false;
                                    return true;
                                });
                                console.log(
                                    `🎁 [createOrder Giveaway] Available Giveaway vouchers (enabled, valid, usedCount=0, isSended=0): ${availableVouchers.length}`
                                );
                                if (availableVouchers.length === 0) {
                                    return;
                                }

                                const profileRows = await customerDao.getCustomerProfileDao(userId);
                                const customer = Array.isArray(profileRows) ? profileRows[0] : profileRows;
                                const customerEmail = String(customer?.email || "").trim();
                                if (!customerEmail) {
                                    console.warn(`⚠️ [createOrder Giveaway] Skipping email for user ${userId}: no email on profile`);
                                    return;
                                }

                                const customerName =
                                    String(customer?.firstName || "").trim() ||
                                    String(resolvedFullName || "").trim() ||
                                    "Customer";

                                const selectedVoucher =
                                    availableVouchers[Math.floor(Math.random() * availableVouchers.length)];

                                console.log(
                                    `🎁 [createOrder Giveaway] Selected voucher ${selectedVoucher.code} (id=${selectedVoucher.id}) for ${customerEmail}`
                                );

                                const mailInfo = await giveawayVoucherEmailService.sendGiveawayVoucherEmail({
                                    customerEmail,
                                    customerName,
                                    voucher: selectedVoucher,
                                });

                                const markRes = await RetailOrderDao.markGiveawayVoucherSentDao(selectedVoucher.id);
                                console.log(
                                    `✅ [createOrder Giveaway] Voucher ${selectedVoucher.code} (id=${selectedVoucher.id}) sent to ${customerEmail} ` +
                                    `(messageId=${mailInfo?.messageId || "n/a"}) and marked isSended=1 (affectedRows=${markRes?.affectedRows ?? "?"})`
                                );
                            } catch (giveawayErr) {
                                console.error(
                                    "❌ [createOrder Giveaway] Dispatch error (non-fatal):",
                                    giveawayErr
                                );
                            }
                        })();
                    } else {
                        console.log(
                            "ℹ️ [createOrder Giveaway] Skipped: order did not use a 'Vouchers' category coupon."
                        );
                    }

                    return safeRespond(201, {
                        status: true,
                        message: "Order created successfully",
                        data: {
                            orderId,
                            processOrderId: primaryProcessOrderId,
                            processOrderIds: createdProcessOrders.map((p) => p.insertId),
                            invoiceNumber: primaryInvNo,
                            invoiceNumbers: createdProcessOrders.map((p) => p.invNo),
                            total: calculatedGrandTotal,
                        },
                    });
                });
            } catch (err) {
                connection.rollback(() => {
                    connection.release();
                });

                if (err.code === "COUPON_INVALID") {
                    return safeRespond(400, {
                        status: false,
                        code: "COUPON_INVALID",
                        message: err.message,
                    });
                }

                if (err.code === "ITEMS_UNAVAILABLE") {
                    return safeRespond(409, {
                        status: false,
                        code: "ITEMS_UNAVAILABLE",
                        message: err.message,
                    });
                }

                console.error("❌ [createOrder] Transaction error:", err);
                return safeRespond(500, {
                    status: false,
                    message: "Order creation failed. Please try again.",
                });
            }
        });
    });
});

// ─── LOOKUP ENDPOINTS ─────────────────────────────────────────────────────────

/**
 * GET /api/order/pickup-centers
 * Returns all available pickup centres from the DB.
 */
exports.getPickupCenters = asyncHandler(async (req, res) => {
    const centers = await RetailOrderDao.getPickupCentersDao();
    return res.status(200).json({
        status: true,
        message: "Pickup centres fetched successfully",
        data: centers,
    });
});

/**
 * GET /api/order/delivery-cities
 * Returns all delivery cities with their charges and companycenterId mapping.
 */
exports.getDeliveryCities = asyncHandler(async (req, res) => {
    const cities = await RetailOrderDao.getDeliveryCitiesDao();
    return res.status(200).json({
        status: true,
        message: "Delivery cities fetched successfully",
        data: cities,
    });
});

/**
 * GET /api/orders/invoice/:orderId
 * Fetches invoice details matching web format.
 */
exports.getInvoiceByOrderId = asyncHandler(async (req, res) => {
    const { orderId } = req.params;
    const { userId } = req.user;
    const { processOrderId, invNo } = req.query;

    const result = await RetailOrderDao.getInvoiceByOrderIdDao(orderId, userId, {
        processOrderId,
        invNo,
    });

    if (!result || !result.invoice) {
        return res.status(404).json({
            status: false,
            message: "Invoice not found for this order.",
        });
    }

    return res.status(200).json({
        status: true,
        message: "Invoice fetched successfully",
        invoice: result.invoice,
    });
});

exports.getDeliveredOrdersTotal = async (req, res) => {
    try {
        const userId = req.params.userId;
        if (!userId || isNaN(parseInt(userId))) {
            return res.status(400).json({ success: false, message: "Invalid user ID" });
        }
        // Authorization check: ensure users can only access their own order totals
        if (parseInt(userId) !== parseInt(req.user.id)) {
            return res.status(403).json({ success: false, message: "Forbidden: Access denied to user data" });
        }
        const result = await RetailOrderDao.getDeliveredOrdersTotal(userId);
        return res.status(200).json({ success: true, data: result });
    } catch (error) {
        console.error("❌ Error in getDeliveredOrdersTotal:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to fetch delivered orders total",
            error: error.message,
        });
    }
};

// Returns YYYY-MM-DD for (today in Sri Lanka + N days)
const getColomboDatePlus = (days) => {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Colombo" });
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
};

/**
 * GET /api/order/schedule-orders
 *
 * Retail:
 *   - Ala carte (isPackage = 0)                       -> today + 2 days
 *   - Package + imdt (isPackage = 1, isFinalizeImdt=1) -> today + 3 days
 * Wholesale: both types use today + 2 days.
 *
 * Add ?exact=1&sheduleDate=YYYY-MM-DD to fetch one specific day for both types.
 */
exports.checkConfirmedSubscriptionOnDate = asyncHandler(async (req, res) => {
    const userId = req.user?.id || req.user?.userId;
    const scheduleDate = String(
        req.query.sheduleDate || req.query.scheduleDate || "",
    ).trim();

    if (!/^\d{4}-\d{2}-\d{2}$/.test(scheduleDate)) {
        return res.status(400).json({
            status: false,
            message: "Valid sheduleDate (YYYY-MM-DD) is required",
            hasConfirmedSubscription: false,
        });
    }

    const result = await RetailOrderDao.checkConfirmedSubscriptionOnDateDao(
        userId,
        scheduleDate,
    );

    return res.status(200).json({
        status: true,
        ...result,
    });
});

exports.getOrdersForSheduleDateEndpoint = asyncHandler(async (req, res) => {
    const userId = req.user?.id || req.user?.userId;

    let buyerType = req.query.buyerType || req.user?.buyerType;
    if (!buyerType || String(buyerType).toLowerCase() !== "wholesale") {
        try {
            const profile = await customerDao.getCustomerProfileDao(userId);
            if (profile && profile.length > 0 && profile[0].buyerType) {
                buyerType = profile[0].buyerType;
            }
        } catch (e) {
            // keep existing buyerType
        }
    }

    const isWholesale =
        String(buyerType || "").trim().toLowerCase() === "wholesale";

    const nowColombo = dayjs().tz(TZ);
    const isAfterCutoff = nowColombo.hour() >= 18;
    const alaCarteGap = isAfterCutoff ? 3 : 2;
    const packageGap = (isWholesale ? 2 : 3) + (isAfterCutoff ? 1 : 0);

    // The client date is ignored unless exact=1 is sent
    const explicitDate = req.query.sheduleDate || req.params.sheduleDate;
    const useExact = String(req.query.exact || "") === "1" && !!explicitDate;

    const alaCarteDate = useExact ? explicitDate : getColomboDatePlus(alaCarteGap);
    const packageDate = useExact ? explicitDate : getColomboDatePlus(packageGap);

    console.log("[schedule-orders]", { userId, isWholesale, alaCarteDate, packageDate });

    const result = await RetailOrderDao.getOrdersForSheduleDate(
        alaCarteDate,
        userId,
        packageDate,
    );

    return res.status(200).json({
        status: true,
        sheduleDate: result.sheduleDate,          // ala carte date
        packageSheduleDate: result.packageDate,   // package date
        orderDate: result.orderDate,
        count: result.count,
        order: result.orders.length > 0 ? result.orders[0] : null,
        orders: result.orders,
    });
});

const sendSubscriptionDeliveryError = (res, err, fallbackMsg) => {
    console.error("❌ [SubscriptionDelivery] Error:", err);
    const statusCode = err?.statusCode || (err?.message === "Invalid orderId or sheduleDate" ? 400 : 500);
    return res.status(statusCode).json({
        status: false,
        message: err?.message || fallbackMsg,
    });
};

exports.getSubscriptionDeliveryConfirmation = async (req, res) => {
    try {
        const userId = req.user?.userId ?? req.user?.id;
        const buyerType = req.user?.buyerType || "Retail";
        const { orderId, sheduleDate } = req.params;
        const data = await RetailOrderDao.getSubscriptionDeliveryConfirmationDao({
            orderId,
            sheduleDate,
            userId,
            buyerType,
        });
        if (!data) {
            return res.status(404).json({ status: false, message: "Order not found" });
        }
        return res.status(200).json({ status: true, data });
    } catch (err) {
        return sendSubscriptionDeliveryError(
            res,
            err,
            "Failed to load order confirmation",
        );
    }
};

/**
 * POST /api/order/pay-reminder-order
 * Updates processorders when customer pays via payment reminder:
 *   - isPaid = 1
 *   - amount = fullTotal
 *   - moneyPaid = card amount paid
 *   - isConfirmed = 1 only for isPackage = 0 OR (isPackage = 1 and isFinalizeImdt = 0); isFinalizeImdt = 1 sets isConfirmed = 0
 */
exports.payReminderOrder = asyncHandler(async (req, res) => {
    const { orderId, processOrderId, amount, moneyPaid, isPaid } = req.body;
    const userId = req.user?.id || req.user?.userId;

    if (!orderId && !processOrderId) {
        return res.status(400).json({
            status: false,
            message: "orderId or processOrderId is required",
        });
    }

    try {
        const result = await RetailOrderDao.payReminderOrderDao({
            orderId,
            processOrderId,
            amount,
            moneyPaid,
            userId,
        });

        // Best effort "Order Confirmed" SMS if invoice number is present
        if (result?.invNo) {
            (async () => {
                try {
                    const smsRes = await orderSmsService.sendOrderConfirmedSms({
                        userId: result.userId || userId,
                        invNo: result.invNo,
                    });
                    console.log(`[payReminderOrder] Confirmed SMS for ${result.invNo}:`, smsRes);
                } catch (smsErr) {
                    console.warn("⚠️ [payReminderOrder] Confirmation SMS error:", smsErr.message);
                }
            })();
        }

        return res.status(200).json({
            status: true,
            message: result.message,
            data: result,
        });
    } catch (error) {
        console.error("❌ [payReminderOrder] Error:", error);
        return res.status(500).json({
            status: false,
            message: error.message || "Failed to update reminder order payment",
        });
    }
});
