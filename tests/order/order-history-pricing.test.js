jest.mock("../../src/startup/database", () => ({
    collectionofficer: {
        query: jest.fn(),
        promise: () => ({
            query: jest.fn(),
        }),
    },
}));

const db = require("../../src/startup/database");
const RetailOrderDao = require("../../src/dao/order.dao");

describe("Order History, View Orders & Order Packages Subscription Pricing", () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    test("getRetailOrderHistoryDao returns quarterlyPrice (3m), halfYearPrice (6m), annualPrice (12m), preserves One-Time orders, and handles null pricing", async () => {
        db.collectionofficer.query.mockImplementation((sql, params, cb) => {
            cb(null, [
                {
                    orderId: 101,
                    parentOrderId: 10,
                    ordType: "Regular",
                    scheduleType: "One Time",
                    validityPeriod: null,
                    fullTotal: 1690,
                    processStatus: "Delivered",
                    invoiceNo: "INV-101",
                    packageId: 1,
                    packageName: "Veggie Pack",
                    packageFee: 1690,
                    quarterlyPrice: 1590,
                    halfYearPrice: 1490,
                    annualPrice: 1190,
                },
                {
                    orderId: 102,
                    parentOrderId: 11,
                    ordType: "Subscription",
                    scheduleType: "Once a Week",
                    validityPeriod: 12,
                    fullTotal: 1590,
                    processStatus: "Ordered",
                    grpStatus: "Active",
                    invoiceNo: "INV-102",
                    packageId: 1,
                    packageName: "Veggie Pack",
                    packageFee: 1690,
                    quarterlyPrice: 1590,
                    halfYearPrice: 1490,
                    annualPrice: 1190,
                },
                {
                    orderId: 103,
                    parentOrderId: 12,
                    ordType: "Subscription",
                    scheduleType: "Once a Week",
                    validityPeriod: 26,
                    fullTotal: 1490,
                    processStatus: "Processing",
                    grpStatus: "Active",
                    invoiceNo: "INV-103",
                    packageId: 1,
                    packageName: "Veggie Pack",
                    packageFee: 1690,
                    quarterlyPrice: 1590,
                    halfYearPrice: 1490,
                    annualPrice: 1190,
                },
                {
                    orderId: 104,
                    parentOrderId: 13,
                    ordType: "Subscription",
                    scheduleType: "Once a Week",
                    validityPeriod: 52,
                    fullTotal: 1190,
                    processStatus: "Cancelled",
                    grpStatus: "Cancelled",
                    invoiceNo: "INV-104",
                    packageId: 1,
                    packageName: "Veggie Pack",
                    packageFee: 1690,
                    quarterlyPrice: 1590,
                    halfYearPrice: 1490,
                    annualPrice: 1190,
                },
                {
                    orderId: 105,
                    parentOrderId: 14,
                    ordType: "Subscription",
                    scheduleType: "Bi-Weekly",
                    validityPeriod: 12,
                    fullTotal: 0,
                    processStatus: "Ordered",
                    grpStatus: "Active",
                    invoiceNo: "INV-105",
                    packageId: 2,
                    packageName: "Fruit Pack",
                    packageFee: 2000,
                    quarterlyPrice: null,
                    halfYearPrice: 1800,
                    annualPrice: 1500,
                },
            ]);
        });

        const history = await RetailOrderDao.getRetailOrderHistoryDao(7);

        expect(history).toHaveLength(5);

        // One-time order unchanged
        expect(history[0]).toEqual(
            expect.objectContaining({
                orderId: "101",
                subscriptionType: "One Time",
                fullTotal: "Rs. 1690.00",
                packagePrice: null,
            }),
        );

        // 3m -> quarterlyPrice (not packageFee 1690)
        expect(history[1]).toEqual(
            expect.objectContaining({
                orderId: "102",
                subscriptionType: "Package",
                plan: "3 Months",
                packagePrice: "1590.00",
            }),
        );

        // 6m -> halfYearPrice
        expect(history[2]).toEqual(
            expect.objectContaining({
                orderId: "103",
                subscriptionType: "Package",
                plan: "6 Months",
                packagePrice: "1490.00",
            }),
        );

        // 12m -> annualPrice (including cancelled)
        expect(history[3]).toEqual(
            expect.objectContaining({
                orderId: "104",
                subscriptionType: "Package",
                plan: "12 Months",
                groupStatus: "Cancelled",
                processStatus: "Cancelled",
                packagePrice: "1190.00",
            }),
        );

        // Missing/null quarterlyPrice handled safely as null (does not fall back to 1690/2000)
        expect(history[4]).toEqual(
            expect.objectContaining({
                orderId: "105",
                subscriptionType: "Package",
                packageName: "Fruit Pack",
                packagePrice: null,
            }),
        );
    });

    test("getRecurringOrderDetailsDao returns tier price for 3m/6m/12m and handles multiple invoices under same parentOrderId", async () => {
        const mockPromiseQuery = jest
            .fn()
            .mockResolvedValueOnce([
                [
                    {
                        parentOrderId: 50,
                        ordType: "Subscription",
                        isPackage: 1,
                        scheduleType: "Once a Week",
                        validityPeriod: 26,
                        selectedDays: '["We"]',
                        scheduleTime: "08:00 AM - 12:00 PM",
                        delivaryMethod: "Delivery",
                        grpStatus: "Active",
                        lastSheduleDate: "2027-06-15",
                        allocatedAmount: 38740,
                        usedallocated: 37250,
                        remainOrdCount: 25,
                    },
                ],
            ])
            .mockResolvedValueOnce([
                [
                    {
                        orderId: 502,
                        invoiceNo: "INV-502",
                        processStatus: "Ordered",
                        scheduleDate: "2026-12-30",
                        fullTotal: 1490,
                        createdAt: "2026-12-14",
                    },
                    {
                        orderId: 501,
                        invoiceNo: "INV-501",
                        processStatus: "Cancelled",
                        scheduleDate: "2026-12-23",
                        fullTotal: 1490,
                        createdAt: "2026-12-14",
                    },
                ],
            ])
            .mockResolvedValueOnce([
                [
                    {
                        packageId: 12,
                        packageName: "Veggie Pack",
                        packageFee: 1690,
                        quarterlyPrice: 1590,
                        halfYearPrice: 1490,
                        annualPrice: 1190,
                    },
                ],
            ]);

        jest.spyOn(db.collectionofficer, "promise").mockReturnValue({
            query: mockPromiseQuery,
        });

        const details = await RetailOrderDao.getRecurringOrderDetailsDao(50, 7);

        expect(details.parentOrderId).toBe("50");
        expect(details.subscriptionType).toBe("Package");
        expect(details.plan).toBe("6 Months");
        expect(details.packageName).toBe("Veggie Pack");
        expect(details.packagePrice).toBe(1490);
        expect(details.orders).toHaveLength(2);
        expect(details.orders[0]).toEqual(
            expect.objectContaining({
                orderId: "502",
                processStatus: "Ordered",
                fullTotal: "Rs. 1490.00",
            }),
        );
        expect(details.orders[1]).toEqual(
            expect.objectContaining({
                orderId: "501",
                processStatus: "Cancelled",
                fullTotal: "Rs. 1490.00",
            }),
        );
    });

    test("getOrderPackageDetailsDao resolves annualPrice for 12m subscription and packageFee for One Time orders", async () => {
        // Subscription (52 weeks -> annualPrice 1190)
        db.collectionofficer.query.mockImplementation((sql, params, cb) => {
            if (sql.includes("FROM processorders po")) {
                return cb(null, [
                    {
                        id: 701,
                        orderId: 70,
                        validityPeriod: 52,
                        ordType: "Subscription",
                        scheduleType: "Once a Week",
                    },
                ]);
            }
            if (sql.includes("FROM orderpackage op")) {
                return cb(null, [
                    {
                        orderPackageId: 901,
                        orderId: 701,
                        packageId: 12,
                        packageQty: 1,
                        packingStatus: "Ordered",
                        displayName: "Veggie Pack",
                        packageImage: null,
                        packageFee: 1690,
                        quarterlyPrice: 1590,
                        halfYearPrice: 1490,
                        annualPrice: 1190,
                        productPrice: 1690,
                        rawProductPrice: 1400,
                        rawPackingFee: 190,
                        rawServiceFee: 100,
                        price: 1690,
                    },
                ]);
            }
            if (sql.includes("FROM orderpackageitems opi")) {
                return cb(null, [
                    {
                        id: 1,
                        orderPackageId: 901,
                        productType: 1,
                        productId: 5,
                        qty: 1,
                        price: 200,
                        itemName: "Carrot",
                        unitType: "kg",
                    },
                ]);
            }
            return cb(null, []);
        });

        const subPackages = await RetailOrderDao.getOrderPackageDetailsDao(701);
        expect(subPackages).toHaveLength(1);
        expect(subPackages[0].priceNum).toBe(1190);
        expect(subPackages[0].productPrice).toBe("Rs. 1190.00");

        // One Time order -> packageFee 1690
        db.collectionofficer.query.mockImplementation((sql, params, cb) => {
            if (sql.includes("FROM processorders po")) {
                return cb(null, [
                    {
                        id: 702,
                        orderId: 71,
                        validityPeriod: null,
                        ordType: "Regular",
                        scheduleType: "One Time",
                    },
                ]);
            }
            if (sql.includes("FROM orderpackage op")) {
                return cb(null, [
                    {
                        orderPackageId: 902,
                        orderId: 702,
                        packageId: 12,
                        packageQty: 1,
                        packingStatus: "Ordered",
                        displayName: "Veggie Pack",
                        packageImage: null,
                        packageFee: 1690,
                        quarterlyPrice: 1590,
                        halfYearPrice: 1490,
                        annualPrice: 1190,
                        productPrice: 1690,
                        rawProductPrice: 1400,
                        rawPackingFee: 190,
                        rawServiceFee: 100,
                        price: 1690,
                    },
                ]);
            }
            if (sql.includes("FROM orderpackageitems opi")) {
                return cb(null, [
                    {
                        id: 2,
                        orderPackageId: 902,
                        productType: 1,
                        productId: 5,
                        qty: 1,
                        price: 200,
                        itemName: "Carrot",
                        unitType: "kg",
                    },
                ]);
            }
            return cb(null, []);
        });

        const oneTimePackages = await RetailOrderDao.getOrderPackageDetailsDao(702);
        expect(oneTimePackages).toHaveLength(1);
        expect(oneTimePackages[0].priceNum).toBe(1690);
        expect(oneTimePackages[0].productPrice).toBe("Rs. 1690.00");
    });

    test("getInvoiceByOrderIdDao omits deliverycharge query and returns Rs. 0.00 deliveryFee and annualPrice unitPrice for Subscription orders", async () => {
        db.collectionofficer.query.mockImplementation((sql, params, cb) => {
            if (sql.includes("FROM deliverycharge")) {
                throw new Error("Should not query deliverycharge for subscription invoice");
            }
            if (sql.includes("FROM processorders po")) {
                return cb(null, [
                    {
                        actualOrderId: 80,
                        ordType: "Subscription",
                        validityPeriod: 52,
                        scheduleType: "Once a Week",
                        isPackage: 1,
                        centerId: null,
                        deliveryMethod: "Delivery",
                        orderDiscount: 0,
                        invoiceDate: "2026-12-15",
                        scheduledDate: "2026-12-23",
                        buildingType: "House",
                        fullTotal: 1190,
                        isCoupon: 0,
                        couponValue: 0,
                        couponType: null,
                        deliveryCharge: 0,
                        processOrderId: 801,
                        invoiceNumber: "INV-801",
                        paymentMethod: "Card",
                        processOrderAmount: 1190,
                        isPaid: 1,
                        creditPaid: 0,
                        moneyPaid: 1190,
                        qrCode: null,
                    },
                ]);
            }
            if (sql.includes("FROM orderpackage op")) {
                return cb(null, [
                    {
                        id: 950,
                        packageId: 12,
                        name: "Veggie Pack",
                        productPrice: 1000,
                        packingFee: 500,
                        serviceFee: 190,
                        packageFee: 1690,
                        quarterlyPrice: 1590,
                        halfYearPrice: 1490,
                        annualPrice: 1190,
                        unitPrice: 1690,
                        Price: 1690,
                        quantity: 1,
                        amount: 1690,
                    },
                ]);
            }
            if (sql.includes("FROM orderadditionalitems oai")) {
                return cb(null, []);
            }
            if (sql.includes("FROM orders o")) {
                return cb(null, [
                    {
                        title: "Mr",
                        fullName: "Pasan",
                        phoneCode1: "+94",
                        phone1: "771234567",
                        buildingType: "House",
                        email: "pasan@example.com",
                        houseNo: "10",
                        street: "Main St",
                        city: "Colombo",
                    },
                ]);
            }
            if (sql.includes("FROM packagedetails pd")) {
                return cb(null, []);
            }
            return cb(null, []);
        });

        const res = await RetailOrderDao.getInvoiceByOrderIdDao(801, 7);
        expect(res.status).toBe(true);
        expect(res.invoice.isSubscription).toBe(true);
        expect(res.invoice.deliveryFee).toBe("Rs. 0.00");
        expect(res.invoice.familyPackItems[0].unitPrice).toBe("Rs. 1190.00");
        expect(res.invoice.familyPackTotal).toBe("Rs. 1190.00");
    });
});
