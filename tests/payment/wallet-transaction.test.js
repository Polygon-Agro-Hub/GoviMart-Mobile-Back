const mockConnection = {
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  commit: jest.fn().mockResolvedValue(undefined),
  rollback: jest.fn().mockResolvedValue(undefined),
  release: jest.fn(),
  query: jest.fn(),
};

const mockPool = {
  promise: () => ({
    getConnection: jest.fn().mockResolvedValue(mockConnection),
    query: jest.fn(),
  }),
};

jest.mock("../../src/startup/database", () => ({
  collectionofficer: mockPool,
  plantcare: mockPool,
  admin: mockPool,
  closeAllPools: jest.fn(),
}));

const customerDao = require("../../src/dao/customer.dao");

describe("Wallet transaction splitting and creditBalance sync", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("negative balance -125 + exact payment 125 creates single CLEAR_NEGATIVE row to 0", () => {
    const res = customerDao.computeWalletTransactionSplits(-125, 125);
    expect(res.balanceBefore).toBe(-125);
    expect(res.balanceAfter).toBe(0);
    expect(res.rows).toEqual([
      {
        type: "CLEAR_NEGATIVE",
        amount: 125,
        balanceBefore: -125,
        balanceAfter: 0,
      },
    ]);
  });

  test("negative balance -125 + overpayment 200 creates CLEAR_NEGATIVE (125) and RECHARGE_BALANCE (75)", () => {
    const res = customerDao.computeWalletTransactionSplits(-125, 200);
    expect(res.balanceBefore).toBe(-125);
    expect(res.balanceAfter).toBe(75);
    expect(res.rows).toEqual([
      {
        type: "CLEAR_NEGATIVE",
        amount: 125,
        balanceBefore: -125,
        balanceAfter: 0,
      },
      {
        type: "RECHARGE_BALANCE",
        amount: 75,
        balanceBefore: 0,
        balanceAfter: 75,
      },
    ]);
  });

  test("negative balance + exact match creates single CLEAR_NEGATIVE row to 0", () => {
    const res = customerDao.computeWalletTransactionSplits(-250, 250);
    expect(res.balanceBefore).toBe(-250);
    expect(res.balanceAfter).toBe(0);
    expect(res.rows).toEqual([
      {
        type: "CLEAR_NEGATIVE",
        amount: 250,
        balanceBefore: -250,
        balanceAfter: 0,
      },
    ]);
  });

  test("negative balance + greater amount creates CLEAR_NEGATIVE and RECHARGE_BALANCE rows", () => {
    const res = customerDao.computeWalletTransactionSplits(-250, 500);
    expect(res.balanceBefore).toBe(-250);
    expect(res.balanceAfter).toBe(250);
    expect(res.rows).toEqual([
      {
        type: "CLEAR_NEGATIVE",
        amount: 250,
        balanceBefore: -250,
        balanceAfter: 0,
      },
      {
        type: "RECHARGE_BALANCE",
        amount: 250,
        balanceBefore: 0,
        balanceAfter: 250,
      },
    ]);
  });

  test("negative balance + smaller amount creates partial CLEAR_NEGATIVE row", () => {
    const res = customerDao.computeWalletTransactionSplits(-250, 100);
    expect(res.balanceBefore).toBe(-250);
    expect(res.balanceAfter).toBe(-150);
    expect(res.rows).toEqual([
      {
        type: "CLEAR_NEGATIVE",
        amount: 100,
        balanceBefore: -250,
        balanceAfter: -150,
      },
    ]);
  });

  test("zero balance creates single RECHARGE_BALANCE row", () => {
    const res = customerDao.computeWalletTransactionSplits(0, 10000);
    expect(res.balanceBefore).toBe(0);
    expect(res.balanceAfter).toBe(10000);
    expect(res.rows).toEqual([
      {
        type: "RECHARGE_BALANCE",
        amount: 10000,
        balanceBefore: 0,
        balanceAfter: 10000,
      },
    ]);
  });

  test("positive balance creates single RECHARGE_BALANCE row", () => {
    const res = customerDao.computeWalletTransactionSplits(2000, 10000);
    expect(res.balanceBefore).toBe(2000);
    expect(res.balanceAfter).toBe(12000);
    expect(res.rows).toEqual([
      {
        type: "RECHARGE_BALANCE",
        amount: 10000,
        balanceBefore: 2000,
        balanceAfter: 12000,
      },
    ]);
  });

  test("handles decimal cents accurately without floating point drift", () => {
    const res = customerDao.computeWalletTransactionSplits(-250.35, 500.1);
    expect(res.rows).toEqual([
      {
        type: "CLEAR_NEGATIVE",
        amount: 250.35,
        balanceBefore: -250.35,
        balanceAfter: 0,
      },
      {
        type: "RECHARGE_BALANCE",
        amount: 249.75,
        balanceBefore: 0,
        balanceAfter: 249.75,
      },
    ]);
    expect(res.balanceAfter).toBe(249.75);
  });

  test("updateCreditBalanceDao inserts 2 rows with distinct unique keys and updates creditBalance to final balanceAfter", async () => {
    const insertedQueries = [];
    mockConnection.query.mockImplementation(async (sql, params) => {
      if (sql.includes("SELECT creditBalance FROM marketplaceusers")) {
        return [[{ creditBalance: "-250.00" }]];
      }
      if (sql.includes("SELECT id, type, amount, balanceBefore, balanceAfter")) {
        return [[]];
      }
      if (sql.includes("SELECT id FROM wallettransaction")) {
        return [[]];
      }
      if (sql.includes("INSERT INTO wallettransaction")) {
        insertedQueries.push({ sql, params });
        return [{ insertId: insertedQueries.length }];
      }
      if (sql.includes("UPDATE marketplaceusers SET creditBalance")) {
        insertedQueries.push({ sql, params });
        return [{ affectedRows: 1 }];
      }
      return [[]];
    });

    const result = await customerDao.updateCreditBalanceDao(42, 500, {
      reference: "WLT_42_12345",
      transactionId: "pay_abc123",
      checkoutId: "chk_xyz789",
    });

    expect(mockConnection.beginTransaction).toHaveBeenCalledTimes(1);
    expect(mockConnection.commit).toHaveBeenCalledTimes(1);
    expect(mockConnection.rollback).not.toHaveBeenCalled();

    expect(result.creditBalance).toBe(250);
    expect(result.transactions).toHaveLength(2);
    expect(result.transactions[0]).toMatchObject({
      type: "CLEAR_NEGATIVE",
      amount: 250,
      balanceBefore: -250,
      balanceAfter: 0,
    });
    expect(result.transactions[1]).toMatchObject({
      type: "RECHARGE_BALANCE",
      amount: 250,
      balanceBefore: 0,
      balanceAfter: 250,
    });

    // Verify unique reference & transactionId suffixes on split row 2
    expect(insertedQueries[0].params[1]).toBe("WLT_42_12345");
    expect(insertedQueries[0].params[4]).toBe("pay_abc123");
    expect(insertedQueries[1].params[1]).toBe("WLT_42_12345_RECHARGE");
    expect(insertedQueries[1].params[4]).toBe("pay_abc123_RECHARGE");
    expect(insertedQueries[0].sql).toContain("updatedAt");
    expect(insertedQueries[1].sql).toContain("updatedAt");

    // Verify marketplaceusers.creditBalance matches final wallettransaction.balanceAfter
    expect(insertedQueries[2].params).toEqual([250, 42]);
  });

  test("updateCreditBalanceDao skips duplicate SUCCEEDED payment idempotently", async () => {
    mockConnection.query.mockImplementation(async (sql) => {
      if (sql.includes("SELECT creditBalance FROM marketplaceusers")) {
        return [[{ creditBalance: "250.00" }]];
      }
      if (sql.includes("SELECT id, type, amount, balanceBefore, balanceAfter")) {
        return [[
          { id: 1, type: "CLEAR_NEGATIVE", amount: "250.00", balanceBefore: "-250.00", balanceAfter: "0.00" },
          { id: 2, type: "RECHARGE_BALANCE", amount: "250.00", balanceBefore: "0.00", balanceAfter: "250.00" },
        ]];
      }
      return [[]];
    });

    const result = await customerDao.updateCreditBalanceDao(42, 500, {
      reference: "WLT_42_12345",
      transactionId: "pay_abc123",
      checkoutId: "chk_xyz789",
    });

    expect(result.duplicate).toBe(true);
    expect(result.creditBalance).toBe(250);
    expect(mockConnection.commit).toHaveBeenCalledTimes(1);
    const mutatingCalls = mockConnection.query.mock.calls.filter(
      ([sql]) => sql.includes("INSERT INTO") || sql.includes("UPDATE ")
    );
    expect(mutatingCalls).toHaveLength(0);
  });

  test("updateCreditBalanceDao updates existing PENDING row in-place and inserts split row 2", async () => {
    const calls = [];
    mockConnection.query.mockImplementation(async (sql, params) => {
      if (sql.includes("SELECT creditBalance FROM marketplaceusers")) {
        return [[{ creditBalance: "-250.00" }]];
      }
      if (sql.includes("SELECT id, type, amount, balanceBefore, balanceAfter")) {
        return [[]];
      }
      if (sql.includes("SELECT id FROM wallettransaction")) {
        return [[{ id: 99 }]];
      }
      if (sql.includes("UPDATE wallettransaction")) {
        calls.push({ op: "update_wt", params });
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("INSERT INTO wallettransaction")) {
        calls.push({ op: "insert_wt", params });
        return [{ insertId: 100 }];
      }
      if (sql.includes("UPDATE marketplaceusers SET creditBalance")) {
        calls.push({ op: "update_user", params });
        return [{ affectedRows: 1 }];
      }
      return [[]];
    });

    const result = await customerDao.updateCreditBalanceDao(42, 500, {
      reference: "WLT_42_12345",
      transactionId: "pay_abc123",
      checkoutId: "chk_xyz789",
    });

    expect(result.creditBalance).toBe(250);
    expect(calls.map((c) => c.op)).toEqual(["update_wt", "insert_wt", "update_user"]);
    expect(calls[0].params[0]).toBe("CLEAR_NEGATIVE");
    expect(calls[0].params[6]).toBe(99);
    expect(calls[1].params[3]).toBe("RECHARGE_BALANCE");
    expect(calls[1].params[1]).toBe("WLT_42_12345_RECHARGE");
    expect(calls[2].params).toEqual([250, 42]);
  });
});
