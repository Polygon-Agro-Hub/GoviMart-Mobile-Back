jest.mock("../../src/startup/database", () => ({
  collectionofficer: { query: jest.fn() },
  plantcare: { query: jest.fn() },
  admin: { query: jest.fn() },
}));

const orderDao = require("../../src/dao/order.dao");

describe("createOrderSubscriptionWithTransactionDao", () => {
  test("inserts packPrice (main package price) and allPackPrice (main + add-on price)", async () => {
    const mockConnection = {
      query: jest.fn((_sql, _values, cb) => cb(null, { insertId: 42 })),
    };

    const insertId = await orderDao.createOrderSubscriptionWithTransactionDao(
      mockConnection,
      {
        orderId: 1001,
        lastSheduleDate: "2027-03-23",
        allSheduleDates: ["2027-01-04", "2027-03-23"],
        allocatedAmount: 18000,
        usedallocated: 16500,
        packPrice: 1200,
        allPackPrice: 1500,
        ordCount: 12,
        remainOrdCount: 11,
        grpStatus: "Active",
      },
    );

    expect(insertId).toBe(42);
    expect(mockConnection.query).toHaveBeenCalledTimes(1);
    const [sql, values] = mockConnection.query.mock.calls[0];
    expect(sql).toContain("packPrice, allPackPrice");
    expect(values[5]).toBe(1200);
    expect(values[6]).toBe(1500);
  });
});
