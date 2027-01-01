jest.mock("../../src/startup/database", () => ({
  collectionofficer: { query: jest.fn() },
  plantcare: { query: jest.fn() },
  admin: { query: jest.fn() },
}));

const db = require("../../src/startup/database");
const orderDao = require("../../src/dao/order.dao");

describe("getAvailableGiveawayVouchersDao", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("filters for Enabled/Active status and non-expired date window using Asia/Colombo date", async () => {
    db.collectionofficer.query.mockImplementation((_sql, _params, cb) =>
      cb(null, [{ id: 620, code: "KV0264913", status: "Enabled" }]),
    );

    const rows = await orderDao.getAvailableGiveawayVouchersDao();

    expect(db.collectionofficer.query).toHaveBeenCalledTimes(1);
    const [sql, params] = db.collectionofficer.query.mock.calls[0];
    expect(sql).toContain("LOWER(TRIM(COALESCE(status, ''))) IN ('enabled', 'active')");
    expect(sql).toContain("(endDate IS NULL OR DATE(endDate) >= ?)");
    expect(sql).toContain("(startDate IS NULL OR DATE(startDate) <= ?)");
    expect(sql).toContain("COALESCE(usedCount, 0) = 0");
    expect(sql).toContain("COALESCE(isSended, 0) = 0");
    expect(params).toHaveLength(2);
    expect(params[0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(params[1]).toBe(params[0]);
    expect(rows).toEqual([{ id: 620, code: "KV0264913", status: "Enabled" }]);
  });
});
