jest.mock("../../src/startup/database", () => ({
  collectionofficer: {
    getConnection: jest.fn(),
    query: jest.fn(),
  },
  plantcare: { query: jest.fn() },
  admin: { query: jest.fn() },
}));

jest.mock("../../src/dao/order.dao");
jest.mock("../../src/dao/cart.dao");
jest.mock("../../src/dao/customer.dao");
jest.mock("../../src/dao/product.dao");
jest.mock("../../src/services/sms/order-sms.service", () => ({
  sendOrderPlacedPayToConfirmSms: jest.fn().mockResolvedValue(true),
  sendOrderConfirmedSms: jest.fn().mockResolvedValue(true),
  sendOrderPlacedAfterEpsdCreditSms: jest.fn().mockResolvedValue(true),
  sendOrderPlacedAfterEpsdSms: jest.fn().mockResolvedValue(true),
}));

const db = require("../../src/startup/database");
const RetailOrderDao = require("../../src/dao/order.dao");
const cartDao = require("../../src/dao/cart.dao");
const customerDao = require("../../src/dao/customer.dao");
const ProductDao = require("../../src/dao/product.dao");
const orderEp = require("../../src/endpoint/order.ep");

describe("Direct Subscription Order Isolation & ordersubcriptions Persistence", () => {
  let fakeConnection;

  beforeEach(() => {
    jest.clearAllMocks();
    fakeConnection = {
      beginTransaction: (cb) => cb(null),
      commit: (cb) => cb(null),
      rollback: (cb) => cb(),
      release: jest.fn(),
    };
    db.collectionofficer.getConnection.mockImplementation((cb) =>
      cb(null, fakeConnection),
    );
    ProductDao.checkAvailabilityDao.mockResolvedValue({
      products: {},
      packages: { 12: true },
    });
    ProductDao.getPackageDetailsByIdDao.mockResolvedValue({
      id: 12,
      displayName: "Veggie Pack",
      packageType: "Recurring",
      annualPrice: 1190,
      halfYearPrice: 1490,
      quarterlyPrice: 1590,
      packageFee: 1690,
    });
    customerDao.getAccountDetailsDao.mockResolvedValue([
      {
        title: "Mr",
        firstName: "Jane",
        lastName: "Doe",
        phoneCode: "+94",
        phoneNumber: "771234567",
        buyerType: "Retail",
      },
    ]);
    RetailOrderDao.createOrderWithTransactionDao.mockResolvedValue(999);
    RetailOrderDao.createOrderAddressWithTransactionDao.mockResolvedValue(true);
    RetailOrderDao.createProcessOrderWithTransactionDao.mockResolvedValue({
      insertId: 501,
      invNo: "INV-501",
    });
    RetailOrderDao.saveOrderItemsWithTransactionDao.mockResolvedValue(true);
    RetailOrderDao.createOrderSubscriptionWithTransactionDao.mockResolvedValue(1);
    RetailOrderDao.recalculateAndPersistCreditLimitDao.mockResolvedValue(true);
  });

  test("12-month subscription creates 1 processorder (skipping QR when != EPSD) + 1 ordersubcriptions row with remainOrdCount=51 and ignores cart", async () => {
    const req = {
      user: { id: 7, phoneNumber: "771234567" },
      body: {
        cartId: 0,
        isSubscription: true,
        subscriptionPackageId: 12,
        subscriptionPlan: {
          id: "12m",
          title: "12 Months",
          pricePerWeek: 1190,
          weeks: 52,
          freeDelivery: true,
        },
        paymentMethod: "card",
        grandTotal: 61880,
        discountAmount: 0,
        deliveryCharge: 250,
        creditPaid: 0,
        moneyPaid: 61880,
        checkoutDetails: {
          deliveryMethod: "home",
          buildingType: "house",
          cityName: "Colombo",
          houseNo: "10",
          street: "Main St",
          scheduleType: "Once a Week",
          earliestDeliveryDate: "2026-12-17",
          recurringDays: ["We"],
          validityWeeks: "52",
          calculatedOrders: Array.from({ length: 52 }, (_, idx) => {
            const d = new Date(2026, 11, 23 + idx * 7);
            const yyyy = d.getFullYear();
            const mm = String(d.getMonth() + 1).padStart(2, "0");
            const dd = String(d.getDate()).padStart(2, "0");
            return { index: idx + 1, label: `${idx + 1}`, date: `${yyyy}-${mm}-${dd}` };
          }),
        },
      },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await orderEp.createOrder(req, res, jest.fn());
    await new Promise((resolve) => setImmediate(resolve));

    expect(res.status).toHaveBeenCalledWith(201);
    expect(cartDao.getCartByUserIdDao).not.toHaveBeenCalled();
    expect(RetailOrderDao.validateCartDao).not.toHaveBeenCalled();
    expect(RetailOrderDao.getCartItemsForOrderDao).not.toHaveBeenCalled();
    expect(RetailOrderDao.clearCartAfterOrderDao).not.toHaveBeenCalled();

    expect(RetailOrderDao.createOrderWithTransactionDao).toHaveBeenCalledWith(
      fakeConnection,
      expect.objectContaining({
        sheduleType: "Once a Week",
        validityPeriod: 52,
        deliveryCharge: 0,
        fullTotal: 61880,
        isPackage: 1,
      }),
    );

    // Only 1st processorder is created, and skipQrCode=true because 2026-12-23 !== EPSD 2026-12-17
    expect(RetailOrderDao.createProcessOrderWithTransactionDao).toHaveBeenCalledTimes(1);
    expect(RetailOrderDao.createProcessOrderWithTransactionDao).toHaveBeenCalledWith(
      fakeConnection,
      expect.objectContaining({
        orderId: 999,
        skipQrCode: true,
        deliveryCharge: 0,
      }),
    );

    expect(RetailOrderDao.createOrderSubscriptionWithTransactionDao).toHaveBeenCalledTimes(1);
    expect(RetailOrderDao.createOrderSubscriptionWithTransactionDao).toHaveBeenCalledWith(
      fakeConnection,
      expect.objectContaining({
        orderId: 999,
        allocatedAmount: 61880,
        usedallocated: 61880,
        remainOrdCount: 51,
        grpStatus: "Active",
      }),
    );
  });

  test("3-month subscription uses 12 weeks and generates QR code when 1st schedule date equals EPSD", async () => {
    const req = {
      user: { id: 8, phoneNumber: "771234567" },
      body: {
        cartId: 0,
        isSubscription: true,
        subscriptionPackageId: 12,
        subscriptionPlan: {
          id: "3m",
          title: "3 Months",
          pricePerWeek: 1590,
          weeks: 12,
          freeDelivery: true,
        },
        paymentMethod: "card",
        grandTotal: 19080,
        discountAmount: 0,
        deliveryCharge: 0,
        creditPaid: 0,
        moneyPaid: 19080,
        checkoutDetails: {
          deliveryMethod: "home",
          buildingType: "house",
          cityName: "Colombo",
          houseNo: "10",
          street: "Main St",
          scheduleType: "Once a Week",
          earliestDeliveryDate: "2026-12-17",
          recurringDays: ["Th"],
          validityWeeks: "12",
          calculatedOrders: Array.from({ length: 12 }, (_, idx) => {
            const d = new Date(2026, 11, 17 + idx * 7);
            const yyyy = d.getFullYear();
            const mm = String(d.getMonth() + 1).padStart(2, "0");
            const dd = String(d.getDate()).padStart(2, "0");
            return { index: idx + 1, label: `${idx + 1}`, date: `${yyyy}-${mm}-${dd}` };
          }),
        },
      },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await orderEp.createOrder(req, res, jest.fn());
    await new Promise((resolve) => setImmediate(resolve));

    expect(res.status).toHaveBeenCalledWith(201);
    expect(RetailOrderDao.createOrderWithTransactionDao).toHaveBeenCalledWith(
      fakeConnection,
      expect.objectContaining({
        validityPeriod: 12,
        fullTotal: 19080,
      }),
    );
    expect(RetailOrderDao.createProcessOrderWithTransactionDao).toHaveBeenCalledWith(
      fakeConnection,
      expect.objectContaining({
        skipQrCode: false,
      }),
    );
    expect(RetailOrderDao.createOrderSubscriptionWithTransactionDao).toHaveBeenCalledWith(
      fakeConnection,
      expect.objectContaining({
        orderId: 999,
        allocatedAmount: 19080,
        usedallocated: 19080,
        remainOrdCount: 11,
        grpStatus: "Active",
      }),
    );
  });

  test("existing non-subscription recurring order creates 1 processorder, skips QR when != EPSD, inserts ordersubcriptions without allocatedAmount, and clears cart", async () => {
    cartDao.getCartByUserIdDao.mockResolvedValue({ id: 44, buyerType: "Retail" });
    RetailOrderDao.validateCartDao.mockResolvedValue(true);
    RetailOrderDao.checkCartItemsAvailabilityDao.mockResolvedValue({
      hasUnavailableItems: false,
    });
    RetailOrderDao.getCartItemsForOrderDao.mockResolvedValue([
      { packageId: 12, qty: 1, itemType: "package" },
    ]);
    cartDao.getCartProductsDao.mockResolvedValue([]);
    cartDao.getCartPackagesDao.mockResolvedValue([
      { id: 12, quantity: 1, price: 1690 },
    ]);
    RetailOrderDao.clearCartAfterOrderDao.mockResolvedValue(true);

    const req = {
      user: { id: 9, phoneNumber: "771234567" },
      body: {
        cartId: 44,
        paymentMethod: "cash",
        grandTotal: 1690,
        discountAmount: 0,
        deliveryCharge: 0,
        creditPaid: 0,
        moneyPaid: 1690,
        checkoutDetails: {
          deliveryMethod: "home",
          buildingType: "house",
          cityName: "Colombo",
          houseNo: "10",
          street: "Main St",
          scheduleType: "Once a Week",
          earliestDeliveryDate: "2026-12-17",
          recurringDays: ["We"],
          validityWeeks: "4",
          calculatedOrders: [
            { index: 1, label: "1st Order", date: "2026-12-23" },
            { index: 2, label: "2nd Order", date: "2026-12-30" },
            { index: 3, label: "3rd Order", date: "2027-01-06" },
            { index: 4, label: "4th Order", date: "2027-01-13" },
          ],
        },
      },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await orderEp.createOrder(req, res, jest.fn());
    await new Promise((resolve) => setImmediate(resolve));

    expect(res.status).toHaveBeenCalledWith(201);
    expect(RetailOrderDao.createProcessOrderWithTransactionDao).toHaveBeenCalledTimes(1);
    expect(RetailOrderDao.createProcessOrderWithTransactionDao).toHaveBeenCalledWith(
      fakeConnection,
      expect.objectContaining({
        skipQrCode: true,
      }),
    );
    expect(RetailOrderDao.createOrderSubscriptionWithTransactionDao).toHaveBeenCalledTimes(1);
    expect(RetailOrderDao.createOrderSubscriptionWithTransactionDao).toHaveBeenCalledWith(
      fakeConnection,
      expect.objectContaining({
        orderId: 999,
        allocatedAmount: null,
        usedallocated: null,
        remainOrdCount: 3,
        grpStatus: "Active",
      }),
    );
    expect(RetailOrderDao.clearCartAfterOrderDao).toHaveBeenCalledWith(44);
  });

  test("existing One Time order skips QR when schedule date != EPSD", async () => {
    cartDao.getCartByUserIdDao.mockResolvedValue({ id: 45, buyerType: "Retail" });
    RetailOrderDao.validateCartDao.mockResolvedValue(true);
    RetailOrderDao.checkCartItemsAvailabilityDao.mockResolvedValue({
      hasUnavailableItems: false,
    });
    RetailOrderDao.getCartItemsForOrderDao.mockResolvedValue([
      { packageId: 12, qty: 1, itemType: "package" },
    ]);
    cartDao.getCartProductsDao.mockResolvedValue([]);
    cartDao.getCartPackagesDao.mockResolvedValue([
      { id: 12, quantity: 1, price: 1690 },
    ]);
    RetailOrderDao.clearCartAfterOrderDao.mockResolvedValue(true);

    const req = {
      user: { id: 10, phoneNumber: "771234567" },
      body: {
        cartId: 45,
        paymentMethod: "cash",
        grandTotal: 1690,
        discountAmount: 0,
        deliveryCharge: 0,
        creditPaid: 0,
        moneyPaid: 1690,
        checkoutDetails: {
          deliveryMethod: "home",
          buildingType: "house",
          cityName: "Colombo",
          houseNo: "10",
          street: "Main St",
          scheduleType: "One Time",
          earliestDeliveryDate: "2026-12-17",
          deliveryDate: "2026-12-25",
        },
      },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await orderEp.createOrder(req, res, jest.fn());
    await new Promise((resolve) => setImmediate(resolve));

    expect(res.status).toHaveBeenCalledWith(201);
    expect(RetailOrderDao.createProcessOrderWithTransactionDao).toHaveBeenCalledTimes(1);
    expect(RetailOrderDao.createProcessOrderWithTransactionDao).toHaveBeenCalledWith(
      fakeConnection,
      expect.objectContaining({
        skipQrCode: true,
      }),
    );
    expect(RetailOrderDao.createOrderSubscriptionWithTransactionDao).not.toHaveBeenCalled();
  });

  test("subscription order rejects cash paymentMethod", async () => {
    const req = {
      user: { id: 11, phoneNumber: "771234567" },
      body: {
        cartId: 0,
        isSubscription: true,
        subscriptionPackageId: 12,
        subscriptionPlan: {
          id: "12m",
          title: "12 Months",
          pricePerWeek: 1190,
          weeks: 52,
          freeDelivery: true,
        },
        paymentMethod: "cash",
        grandTotal: 61880,
        discountAmount: 0,
        deliveryCharge: 0,
        creditPaid: 0,
        moneyPaid: 61880,
        checkoutDetails: {
          deliveryMethod: "home",
          scheduleType: "Once a Week",
        },
      },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await orderEp.createOrder(req, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: false,
        message: "Cash on delivery is not available for subscription orders",
      }),
    );
  });
});
