const Joi = require('joi');

exports.couponValidationSchema = Joi.object({
    coupon: Joi.string().required(),
    deliveryMethod: Joi.string().allow('home', 'pickup', 'Delivery', 'Pickup').required(),
    cartTotal: Joi.number().min(0).optional(),
    packageTotal: Joi.number().min(0).optional(),
    hasPackages: Joi.boolean().optional(),
    cartId: Joi.number().integer().positive().optional(),
    isSubscription: Joi.boolean().optional(),
    subscriptionPackageId: Joi.number().integer().positive().optional(),
});

// ─── Order Creation Validation ────────────────────────────────────────────────
exports.createOrderSchema = Joi.object({
    cartId: Joi.number().integer().allow(0, null).optional(),
    isSubscription: Joi.boolean().optional(),
    subscriptionPackageId: Joi.number().integer().positive().optional(),
    addOnPackageIds: Joi.array().items(Joi.number().integer().positive()).optional(),
    subscriptionPlan: Joi.object({
        id: Joi.string().valid('12m', '6m', '3m').required(),
        title: Joi.string().optional(),
        pricePerWeek: Joi.number().min(0).optional(),
        weeks: Joi.number().integer().positive().optional(),
        freeDelivery: Joi.boolean().optional(),
    }).unknown(true).optional(),
    paymentMethod: Joi.string().valid('cash', 'card', 'Cash', 'Card', 'payhere', 'PayHere', 'credit', 'Credit').required(),
    grandTotal: Joi.number().min(0).required(),
    discountAmount: Joi.number().min(0).default(0),
    deliveryCharge: Joi.number().min(0).default(0),
    creditPaid: Joi.number().min(0).default(0),
    moneyPaid: Joi.number().min(0).default(0),
    isPaid: Joi.number().valid(0, 1).optional(),
    amount: Joi.number().min(0).optional(),
    isFinalizeImdt: Joi.number().valid(0, 1).default(0),
    //session ID passed from frontend so server can verify payment directly with gateway
    checkoutSessionId: Joi.string().allow('', null).optional(),
    paymentId: Joi.string().allow('', null).optional(),
    checkoutDetails: Joi.object({
        deliveryMethod: Joi.string().valid('home', 'pickup').required(),
        title: Joi.string().allow('', null).optional(),
        fullName: Joi.string().allow('', null).optional(),
        phoneCode1: Joi.string().allow('', null).optional(),
        phone1: Joi.string().allow('', null).optional(),
        phoneCode2: Joi.string().allow('', null).optional(),
        phone2: Joi.string().allow('', null).optional(),
        // Home delivery fields
        buildingType: Joi.string().allow('', null).optional(),
        cityName: Joi.string().allow('', null).optional(),
        companycenterId: Joi.number().allow(null).optional(),
        houseNo: Joi.string().allow('', null).optional(),
        street: Joi.string().allow('', null).optional(),
        buildingNo: Joi.string().allow('', null).optional(),
        buildingName: Joi.string().allow('', null).optional(),
        flatNumber: Joi.string().allow('', null).optional(),
        floorNumber: Joi.string().allow('', null).optional(),
        saveAs: Joi.string().allow('', null).optional(),
        // Pickup fields
        centerId: Joi.number().allow(null).optional(),
        centreName: Joi.string().allow('', null).optional(),
        // Schedule fields
        scheduleType: Joi.string().allow('', null).optional(),
        deliveryDate: Joi.string().allow('', null).optional(),
        timeSlot: Joi.string().allow('', null).optional(),
        recurringDays: Joi.array().items(Joi.string()).optional(),
        selectedDays: Joi.alternatives().try(Joi.array().items(Joi.string()), Joi.string()).optional(),
        validityWeeks: Joi.alternatives().try(Joi.string(), Joi.number()).optional(),
        validityPeriod: Joi.alternatives().try(Joi.string(), Joi.number()).optional(),
        calculatedOrders: Joi.array().items(Joi.object()).optional(),
        // Geo
        geoLatitude: Joi.number().allow(null).optional(),
        geoLongitude: Joi.number().allow(null).optional(),
        // Coupon (supports legacy single coupon and stacked Selling voucher + free vouchers/promos)
        isCoupon: Joi.boolean().default(false),
        couponId: Joi.number().integer().positive().allow(null).optional(),
        couponValue: Joi.number().min(0).default(0),
        couponType: Joi.string().allow('', null).optional(),
        couponCode: Joi.string().allow('', null).optional(),
        coupons: Joi.array().items(
            Joi.object({
                couponId: Joi.number().integer().positive().allow(null).optional(),
                code: Joi.string().allow('', null).optional(),
                couponValue: Joi.number().min(0).default(0),
                discount: Joi.number().min(0).optional(),
                type: Joi.string().allow('', null).optional(),
                category: Joi.string().allow('', null).optional(),
                isFreeDelivery: Joi.boolean().optional(),
            }).unknown(true)
        ).optional(),
    }).unknown(true).required(),
}).unknown(true);

