jest.mock("../../src/startup/database", () => ({
    collectionofficer: {
        getConnection: jest.fn(),
        query: jest.fn(),
        promise: () => ({ query: jest.fn() }),
    },
}));

const mockSendMail = jest.fn();
jest.mock("nodemailer", () => ({
    createTransport: jest.fn(() => ({
        sendMail: mockSendMail,
    })),
}));

jest.mock("../../src/dao/order.dao", () => ({
    getCouponForUpdateWithTransactionDao: jest.fn(),
    hasUserUsedCouponWithTransactionDao: jest.fn(),
    incrementCouponUsedCountWithTransactionDao: jest.fn(),
    createOrderWithTransactionDao: jest.fn(),
    createOrderAddressWithTransactionDao: jest.fn(),
    createProcessOrderWithTransactionDao: jest.fn(),
    saveOrderItemsWithTransactionDao: jest.fn(),
    deductUserCreditBalanceWithTransactionDao: jest.fn(),
    clearCartAfterOrderDao: jest.fn(() => Promise.resolve()),
    recalculateAndPersistCreditLimitDao: jest.fn(() => Promise.resolve()),
    getAvailableGiveawayVouchersDao: jest.fn(),
    markGiveawayVoucherSentDao: jest.fn(() => Promise.resolve({ affectedRows: 1 })),
}));

jest.mock("../../src/dao/cart.dao", () => ({
    getCartByUserIdDao: jest.fn(),
    getCartProductsDao: jest.fn(),
    getCartPackagesDao: jest.fn(),
}));

jest.mock("../../src/dao/customer.dao", () => ({
    getCustomerProfileDao: jest.fn(),
}));

jest.mock("../../src/dao/product.dao", () => ({
    getPackageDetailsByIdDao: jest.fn(),
}));

jest.mock("../../src/services/sms/order-sms.service", () => ({
    sendOrderPlacedPayToConfirmSms: jest.fn(() => Promise.resolve()),
    sendOrderConfirmedSms: jest.fn(() => Promise.resolve()),
    sendOrderPlacedAfterEpsdCreditSms: jest.fn(() => Promise.resolve()),
    sendOrderPlacedAfterEpsdSms: jest.fn(() => Promise.resolve()),
}));

const db = require("../../src/startup/database");
const RetailOrderDao = require("../../src/dao/order.dao");
const cartDao = require("../../src/dao/cart.dao");
const customerDao = require("../../src/dao/customer.dao");
const orderEp = require("../../src/endpoint/order.ep");
const {
    buildGiveawayVoucherEmailHtml,
} = require("../../src/services/email/giveaway-voucher-email.service");

const createMockRes = () => {
    const res = {
        statusCode: 200,
        body: null,
        status: jest.fn((code) => {
            res.statusCode = code;
            return res;
        }),
        json: jest.fn((payload) => {
            res.body = payload;
            return res;
        }),
    };
    return res;
};

const flushPromises = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
};

const setupSuccessfulCartOrderMocks = ({ couponRow }) => {
    const mockConn = {
        beginTransaction: jest.fn((cb) => cb(null)),
        commit: jest.fn((cb) => cb(null)),
        rollback: jest.fn((cb) => cb && cb()),
        release: jest.fn(),
    };
    db.collectionofficer.getConnection.mockImplementation((cb) => cb(null, mockConn));

    cartDao.getCartByUserIdDao.mockResolvedValue({
        id: 10,
        buyerType: "Retail",
    });

    // Inject order.dao internals expected by non-subscription cart flow
    RetailOrderDao.validateCartDao = jest.fn().mockResolvedValue(true);
    RetailOrderDao.checkCartItemsAvailabilityDao = jest
        .fn()
        .mockResolvedValue({ hasUnavailableItems: false });
    RetailOrderDao.getCartItemsForOrderDao = jest.fn().mockResolvedValue([
        { itemType: "product", mpItemId: 1, quantity: 1, price: 2000 },
    ]);
    cartDao.getCartProductsDao.mockResolvedValue([
        { id: 1, quantity: 1, normalPrice: 2000, discountedPrice: 2000, unit: "kg" },
    ]);
    cartDao.getCartPackagesDao.mockResolvedValue([]);

    RetailOrderDao.getCouponForUpdateWithTransactionDao.mockResolvedValue(couponRow || null);
    RetailOrderDao.hasUserUsedCouponWithTransactionDao.mockResolvedValue(false);
    RetailOrderDao.incrementCouponUsedCountWithTransactionDao.mockResolvedValue({
        affectedRows: 1,
    });
    RetailOrderDao.createOrderWithTransactionDao.mockResolvedValue(888);
    RetailOrderDao.createProcessOrderWithTransactionDao.mockResolvedValue({
        insertId: 999,
        invNo: "INV-888",
    });
    RetailOrderDao.saveOrderItemsWithTransactionDao.mockResolvedValue();
};

const buildOrderReq = ({ isCoupon = true, couponCode = "VOUCH500", couponCategory = "Vouchers" } = {}) => ({
    user: { id: 77 },
    body: {
        cartId: 10,
        paymentMethod: "cash",
        grandTotal: 1500,
        discountAmount: 0,
        deliveryCharge: 0,
        creditPaid: 0,
        moneyPaid: 1500,
        isFinalizeImdt: 0,
        checkoutDetails: {
            deliveryMethod: "pickup",
            title: "Mr",
            fullName: "Pasan Perera",
            phoneCode1: "+94",
            phone1: "771234567",
            centerId: 1,
            scheduleType: "One Time",
            deliveryDate: "2026-12-25",
            timeSlot: "8:00 AM - 12:00 PM",
            isCoupon,
            couponId: isCoupon ? 12 : null,
            couponCode: isCoupon ? couponCode : null,
            couponValue: isCoupon ? 500 : 0,
            couponType: isCoupon ? "Fixed Amount" : null,
            couponCategory,
        },
    },
});

describe("Giveaway voucher email templates & post-order dispatch", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        process.env.EMAIL_USER = "noreply@polygon.lk";
        process.env.EMAIL_PASS = "secret";
        mockSendMail.mockResolvedValue({ messageId: "msg-1" });
    });

    test("builds restricted giveaway template with minimum order value and package requirement", () => {
        const { subject, html, attachments } = buildGiveawayVoucherEmailHtml({
            customerName: "Pasan",
            voucher: {
                id: 1,
                code: "GIFT1200",
                type: "Fixed Amount",
                fixDiscount: 1200,
                checkLimit: 1,
                priceLimit: 5000,
                applicatedTo: "Package Only",
                endDate: "2027-01-01T10:00:00.000Z",
            },
        });

        expect(subject).toContain("Congratulations! You've Won a FREE Gift Coupon from Polygon!");
        expect(html).toContain("Dear Pasan,");
        expect(html).toContain("GIFT1200");
        expect(html).toContain("Rs. 1,200.00 OFF");
        expect(html).toContain("Minimum order value: Rs. 5,000.00");
        expect(html).toContain("Cart must include at least one package.");
        expect(html).toContain("1st January 2027");
        expect(html).toContain("Shop Now");
        expect(html).toContain("cid:voucher-banner");
        expect(attachments.some((a) => a.cid === "voucher-banner")).toBe(true);
    });

    test("builds unrestricted giveaway template omitting min order value and package requirement", () => {
        const { html } = buildGiveawayVoucherEmailHtml({
            customerName: "Pasan",
            voucher: {
                id: 2,
                code: "GIFT1200",
                type: "Fixed Amount",
                fixDiscount: 1200,
                checkLimit: 0,
                priceLimit: null,
                applicatedTo: "Entire Value",
                endDate: "2027-01-01T10:00:00.000Z",
            },
        });

        expect(html).toContain("Dear Pasan,");
        expect(html).toContain("GIFT1200");
        expect(html).toContain("Discount: Rs. 1,200.00 OFF");
        expect(html).toContain("1st January 2027");
        expect(html).not.toContain("Minimum order value:");
        expect(html).not.toContain("Cart must include at least one package.");
    });

    test("applying a Vouchers coupon sends a Giveaway voucher email and sets isSended = 1", async () => {
        setupSuccessfulCartOrderMocks({
            couponRow: {
                id: 12,
                code: "VOUCH500",
                category: "Vouchers",
                applicatedTo: "Entire Value",
                type: "Fixed Amount",
                status: "Enabled",
                checkLimit: 0,
                fixDiscount: 500,
                allowCount: 5,
                usedCount: 0,
            },
        });

        customerDao.getCustomerProfileDao.mockResolvedValue([
            { id: 77, firstName: "Pasan", email: "pasan@example.com" },
        ]);
        RetailOrderDao.getAvailableGiveawayVouchersDao.mockResolvedValue([
            {
                id: 401,
                category: "Giveaway",
                applicatedTo: "Entire Value",
                code: "GIFT1200",
                type: "Fixed Amount",
                fixDiscount: 1200,
                checkLimit: 0,
                usedCount: 0,
                isSended: 0,
                endDate: "2027-01-01",
            },
        ]);

        const req = buildOrderReq({ isCoupon: true });
        const res = createMockRes();
        await orderEp.createOrder(req, res);
        await flushPromises();

        expect(res.statusCode).toBe(201);
        expect(RetailOrderDao.getAvailableGiveawayVouchersDao).toHaveBeenCalledTimes(1);
        expect(mockSendMail).toHaveBeenCalledTimes(1);
        expect(mockSendMail.mock.calls[0][0].to).toBe("pasan@example.com");
        expect(mockSendMail.mock.calls[0][0].html).toContain("GIFT1200");
        expect(RetailOrderDao.markGiveawayVoucherSentDao).toHaveBeenCalledWith(401);
    });

    test("applying a Promos coupon does not send a Giveaway voucher", async () => {
        setupSuccessfulCartOrderMocks({
            couponRow: {
                id: 15,
                code: "PROMO500",
                category: "Promos",
                applicatedTo: "Entire Value",
                type: "Fixed Amount",
                status: "Enabled",
                checkLimit: 0,
                fixDiscount: 500,
            },
        });

        const req = buildOrderReq({
            isCoupon: true,
            couponCode: "PROMO500",
            couponCategory: "Promos",
        });
        const res = createMockRes();
        await orderEp.createOrder(req, res);
        await flushPromises();

        expect(res.statusCode).toBe(201);
        expect(RetailOrderDao.getAvailableGiveawayVouchersDao).not.toHaveBeenCalled();
        expect(mockSendMail).not.toHaveBeenCalled();
        expect(RetailOrderDao.markGiveawayVoucherSentDao).not.toHaveBeenCalled();
    });

    test("does nothing when no Giveaway vouchers exist", async () => {
        setupSuccessfulCartOrderMocks({
            couponRow: {
                id: 12,
                code: "VOUCH500",
                category: "Vouchers",
                applicatedTo: "Entire Value",
                type: "Fixed Amount",
                status: "Enabled",
                checkLimit: 0,
                fixDiscount: 500,
                allowCount: 5,
                usedCount: 0,
            },
        });
        RetailOrderDao.getAvailableGiveawayVouchersDao.mockResolvedValue([]);

        const req = buildOrderReq({ isCoupon: true });
        const res = createMockRes();
        await orderEp.createOrder(req, res);
        await flushPromises();

        expect(res.statusCode).toBe(201);
        expect(mockSendMail).not.toHaveBeenCalled();
        expect(RetailOrderDao.markGiveawayVoucherSentDao).not.toHaveBeenCalled();
    });

    test("does not mark isSended = 1 if sending email fails", async () => {
        setupSuccessfulCartOrderMocks({
            couponRow: {
                id: 12,
                code: "VOUCH500",
                category: "Vouchers",
                applicatedTo: "Entire Value",
                type: "Fixed Amount",
                status: "Enabled",
                checkLimit: 0,
                fixDiscount: 500,
                allowCount: 5,
                usedCount: 0,
            },
        });
        customerDao.getCustomerProfileDao.mockResolvedValue([
            { id: 77, firstName: "Pasan", email: "pasan@example.com" },
        ]);
        RetailOrderDao.getAvailableGiveawayVouchersDao.mockResolvedValue([
            {
                id: 402,
                category: "Giveaway",
                code: "GIFT1200",
                type: "Fixed Amount",
                fixDiscount: 1200,
                usedCount: 0,
                isSended: 0,
            },
        ]);
        mockSendMail.mockRejectedValueOnce(new Error("SMTP error"));

        const req = buildOrderReq({ isCoupon: true });
        const res = createMockRes();
        await orderEp.createOrder(req, res);
        await flushPromises();

        expect(res.statusCode).toBe(201);
        expect(mockSendMail).toHaveBeenCalledTimes(1);
        expect(RetailOrderDao.markGiveawayVoucherSentDao).not.toHaveBeenCalled();
    });
});
