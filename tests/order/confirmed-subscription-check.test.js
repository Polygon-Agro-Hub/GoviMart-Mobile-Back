jest.mock("../../src/startup/database", () => ({
  collectionofficer: {
    promise: jest.fn(),
  },
  plantcare: { promise: jest.fn() },
  admin: { promise: jest.fn() },
}));

const db = require("../../src/startup/database");
const orderDao = require("../../src/dao/order.dao");

describe("checkConfirmedSubscriptionOnDateDao", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("returns hasConfirmedSubscription=true when a confirmed Ordered subscription processorder exists on date", async () => {
    const queryMock = jest.fn().mockResolvedValue([
      [
        {
          orderId: 101,
          processOrderId: 505,
          sheduleDate: "2026-10-14",
          ordType: "Subscription",
          status: "Ordered",
          isConfirmed: 1,
        },
      ],
    ]);
    db.collectionofficer.promise.mockReturnValue({ query: queryMock });

    const result = await orderDao.checkConfirmedSubscriptionOnDateDao(745, "2026-10-14");

    expect(queryMock).toHaveBeenCalledTimes(1);
    const [sql, params] = queryMock.mock.calls[0];
    expect(sql).toContain("LOWER(TRIM(COALESCE(po.status, ''))) = 'ordered'");
    expect(sql).toContain("COALESCE(po.isConfirmed, 0) = 1");
    expect(sql).toContain("IN ('subscription', 'subscribtion', 'subcription')");
    expect(params).toEqual([745, "2026-10-14"]);
    expect(result).toEqual({
      hasConfirmedSubscription: true,
      orderId: 101,
      processOrderId: 505,
      sheduleDate: "2026-10-14",
    });
  });

  test("returns hasConfirmedSubscription=false when no matching row exists", async () => {
    const queryMock = jest.fn().mockResolvedValue([[]]);
    db.collectionofficer.promise.mockReturnValue({ query: queryMock });

    const result = await orderDao.checkConfirmedSubscriptionOnDateDao(745, "2026-10-15");

    expect(result).toEqual({
      hasConfirmedSubscription: false,
      orderId: null,
      processOrderId: null,
      sheduleDate: "2026-10-15",
    });
  });
});
