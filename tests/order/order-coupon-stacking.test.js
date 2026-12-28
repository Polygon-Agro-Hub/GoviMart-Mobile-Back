jest.mock("../../src/startup/database", () => ({
  collectionofficer: {
    query: jest.fn(),
    getConnection: jest.fn(),
  },
  plantcare: { query: jest.fn() },
  admin: { query: jest.fn() },
}));

const db = require("../../src/startup/database");
const orderDao = require("../../src/dao/order.dao");

describe("ordercoupon stacking DAO helpers", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("saveOrderCouponsWithTransactionDao inserts unique (processOrderId, couponId) rows", async () => {
    const mockConn = {
      query: jest.fn((sql, params, cb) => cb(null, { affectedRows: 3 })),
    };

    const res = await orderDao.saveOrderCouponsWithTransactionDao(mockConn, 501, [
      624,
      622,
      624,
      625,
      null,
      0,
    ]);

    expect(res).toEqual({ affectedRows: 3 });
    expect(mockConn.query).toHaveBeenCalledTimes(1);
    const [sql, params] = mockConn.query.mock.calls[0];
    expect(sql).toBe(
      "INSERT INTO ordercoupon (orderId, couponId) VALUES (?, ?), (?, ?), (?, ?)",
    );
    expect(params).toEqual([501, 624, 501, 622, 501, 625]);
  });

  test("saveOrderCouponsWithTransactionDao skips query when no valid coupon IDs", async () => {
    const mockConn = { query: jest.fn() };
    const res = await orderDao.saveOrderCouponsWithTransactionDao(mockConn, 501, []);
    expect(res).toEqual({ affectedRows: 0 });
    expect(mockConn.query).not.toHaveBeenCalled();
  });

  test("hasUserUsedCouponDao checks both processorders.couponId and ordercoupon.couponId", async () => {
    db.collectionofficer.query.mockImplementation((_sql, _params, cb) => cb(null, [{ 1: 1 }]));
    const used = await orderDao.hasUserUsedCouponDao(42, 624);
    expect(used).toBe(true);
    const [sql, params] = db.collectionofficer.query.mock.calls[0];
    expect(sql).toContain("FROM processorders po");
    expect(sql).toContain("FROM ordercoupon oc");
    expect(params).toEqual([42, 624, 42, 624]);
  });

  test("hasUserUsedCouponWithTransactionDao checks both processorders and ordercoupon", async () => {
    const mockConn = {
      query: jest.fn((_sql, _params, cb) => cb(null, [{ 1: 1 }])),
    };
    const used = await orderDao.hasUserUsedCouponWithTransactionDao(mockConn, 42, 622);
    expect(used).toBe(true);
    const [sql, params] = mockConn.query.mock.calls[0];
    expect(sql).toContain("FROM processorders po");
    expect(sql).toContain("FROM ordercoupon oc");
    expect(params).toEqual([42, 622, 42, 622]);
  });

  test("incrementCouponUsedCountWithTransactionDao allows selling category when allowCount > usedCount", async () => {
    const mockConn = {
      query: jest.fn((_sql, _params, cb) => cb(null, { affectedRows: 1 })),
    };
    const res = await orderDao.incrementCouponUsedCountWithTransactionDao(mockConn, 624);
    expect(res).toEqual({ affectedRows: 1 });
    const [sql, params] = mockConn.query.mock.calls[0];
    expect(sql).toContain("LOWER(category) IN ('vouchers', 'giveaway', 'selling')");
    expect(params).toEqual([624]);
  });
});
