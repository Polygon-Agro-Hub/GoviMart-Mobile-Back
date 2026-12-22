jest.mock("../../src/startup/database", () => ({
  collectionofficer: {
    getConnection: jest.fn(),
    query: jest.fn(),
  },
  plantcare: { query: jest.fn() },
  admin: { query: jest.fn() },
}));

jest.mock("../../src/utils/qrCode.util", () => ({
  generateAndUploadQRCode: jest.fn(),
}));

jest.mock("../../src/dao/packing-target.dao", () => ({
  getRemainingPackingTarget: jest.fn().mockResolvedValue({
    targetLimit: 50,
    confirmOrders: 0,
  }),
}));

jest.mock("../../src/services/notification-cache", () => ({
  markNotificationDispatched: jest.fn(),
}));

jest.mock("../../src/dao/notification.dao", () => ({
  recordDispatchedNotificationDao: jest.fn().mockResolvedValue(true),
}));

jest.mock("../../src/services/salesdash-notification-service", () => ({
  notifySalesDashOrderCancelled: jest.fn().mockResolvedValue(true),
}));

jest.mock("../../src/services/polygon-notification-service", () => ({
  notifyPolygonOrderCancelled: jest.fn().mockResolvedValue(true),
}));

const db = require("../../src/startup/database");
const { generateAndUploadQRCode } = require("../../src/utils/qrCode.util");
const orderDao = require("../../src/dao/order.dao");
const packageReviewDao = require("../../src/dao/package-review.dao");

const createFakeTxEnv = (handler) => {
  const executed = [];
  const state = {
    committed: false,
    rolledBack: false,
    released: false,
  };

  const makeConn = (isInvPool = false) => ({
    beginTransaction: (cb) => cb(null),
    commit: (cb) => {
      state.committed = true;
      cb(null);
    },
    rollback: (cb) => {
      state.rolledBack = true;
      cb();
    },
    release: jest.fn(() => {
      if (!isInvPool) state.released = true;
    }),
    query: jest.fn((sql, params, cb) => {
      executed.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
      handler(sql, params, cb, executed);
    }),
  });

  const mainConn = makeConn(false);
  db.collectionofficer.getConnection.mockImplementation((cb) => {
    // Callers inside createProcessOrderWithTransactionDao open a separate pool
    // connection for CALL generate_invoice_number; handle both cleanly.
    const poolConn = makeConn(true);
    poolConn.query = jest.fn((sql, params, cb2) => {
      if (sql.includes("generate_invoice_number") || sql.includes("@new_inv_no")) {
        handler(sql, params, cb2, executed);
        return;
      }
      executed.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
      mainConn.query(sql, params, cb2);
    });
    // Return mainConn for outer tx, or detect by whether a second getConnection is called
    if (!mainConn.__acquired) {
      mainConn.__acquired = true;
      cb(null, mainConn);
    } else {
      cb(null, poolConn);
    }
  });

  return { mainConn, executed, state };
};

describe("Process Order Creation, Confirmation QR, Recurring Progression & Cancellation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    generateAndUploadQRCode.mockResolvedValue("https://cdn.example.com/qr-INV-NEW.png");
  });

  test("Subscription order uses packPrice for total/fullTotal/amount/allocation, skips QR when skipQrCode=true, and decrements usedallocated & remainOrdCount once", async () => {
    const executed = [];
    const mainConn = {
      query: jest.fn((sql, params, cb) => {
        const clean = sql.replace(/\s+/g, " ").trim();
        executed.push({ sql: clean, params });

        if (clean.includes("FROM orders WHERE id = ?")) {
          return cb(null, [
            { id: 100, userId: 7, ordType: "Subscription", isPackage: 1, delivaryMethod: "Delivery" },
          ]);
        }
        if (clean.includes("FROM processorders WHERE orderId = ?")) {
          return cb(null, [
            {
              id: 500,
              creditPaid: 1190,
              moneyPaid: 0,
              amount: 1190,
              isPaid: 1,
              paymentMethod: "Card",
              deliveryCharge: 0,
            },
          ]);
        }
        if (clean.includes("FROM ordersubcriptions WHERE orderId = ?")) {
          return cb(null, [
            {
              id: 1,
              orderId: 100,
              packPrice: 1190,
              allocatedAmount: 61880,
              usedallocated: 61880,
              ordCount: 52,
              remainOrdCount: 51,
              grpStatus: "Active",
              allSheduleDates: JSON.stringify(["2026-12-23", "2026-12-30"]),
            },
          ]);
        }
        if (clean.includes("FROM orderpackage op WHERE op.orderId = ?")) {
          return cb(null, [{ packageId: 12, qty: 1 }]);
        }
        if (clean.startsWith("INSERT INTO processorders")) {
          return cb(null, { insertId: 501 });
        }
        if (clean.startsWith("INSERT INTO orderpackage")) {
          return cb(null, { insertId: 701 });
        }
        if (clean.startsWith("UPDATE ordersubcriptions")) {
          return cb(null, { affectedRows: 1 });
        }
        return cb(null, []);
      }),
    };

    db.collectionofficer.getConnection.mockImplementation((cb) => {
      cb(null, {
        release: jest.fn(),
        query: jest.fn((sql, _params, cb2) => {
          if (sql.includes("SELECT @new_inv_no")) return cb2(null, [{ inv_no: "INV-501" }]);
          return cb2(null, []);
        }),
      });
    });

    const res = await orderDao.createProcessOrderWithTransactionDao(mainConn, {
      orderId: 100,
      sourceProcessOrderId: 500,
      resolveFromOrder: true,
      progressSubscription: true,
      sheduleDate: "2026-12-30",
      isConfirmed: 0,
      skipQrCode: true,
      isCoupon: 0,
    });

    expect(res).toEqual({ insertId: 501, invNo: "INV-501", qrCodeUrl: null });
    expect(generateAndUploadQRCode).not.toHaveBeenCalled();

    const poInsert = executed.find((e) => e.sql.startsWith("INSERT INTO processorders"));
    expect(poInsert.params).toEqual(
      expect.arrayContaining([100, "INV-501", "Card", 1, 1190, 1190, 0, "Ordered", null]),
    );
    // total=1190, fullTotal=1190, discount=0, deliveryCharge=0 at end of values
    expect(poInsert.params.slice(-4)).toEqual([1190, 1190, 0, 0]);

    const pkgInsert = executed.find((e) => e.sql.startsWith("INSERT INTO orderpackage"));
    expect(pkgInsert.params).toEqual([501, 12, 1]);

    const subUpdates = executed.filter((e) => e.sql.startsWith("UPDATE ordersubcriptions"));
    expect(subUpdates).toHaveLength(1);
    expect(subUpdates[0].sql).toContain("usedallocated = GREATEST");
    expect(subUpdates[0].sql).toContain("remainOrdCount = GREATEST");
    expect(subUpdates[0].params).toEqual([100]);
  });

  test("Regular package order (isPackage = 1) reads packageFee + live discounted/normal item prices + unit conversion, computes discount = total - fullTotal, and inserts package + item rows", async () => {
    const executed = [];
    const mainConn = {
      query: jest.fn((sql, params, cb) => {
        const clean = sql.replace(/\s+/g, " ").trim();
        executed.push({ sql: clean, params });

        if (clean.includes("FROM orders WHERE id = ?")) {
          return cb(null, [
            { id: 200, userId: 9, ordType: "Regular", isPackage: 1, delivaryMethod: "Delivery" },
          ]);
        }
        if (clean.includes("FROM processorders WHERE orderId = ?")) {
          return cb(null, [
            { id: 600, paymentMethod: "Cash", deliveryCharge: 250 },
          ]);
        }
        if (clean.includes("FROM deliverycharge d")) {
          return cb(null, []);
        }
        if (clean.includes("FROM orderpackage op") && clean.includes("marketplacepackages mp")) {
          return cb(null, [{ packageId: 15, qty: 1, packageFee: 1500 }]);
        }
        if (clean.includes("FROM orderadditionalitems oai")) {
          return cb(null, [
            // 500 g of Carrot (normalPrice 400/kg, discountedPrice 320/kg) => normal 200, price 160, disc 40
            { productId: 31, qty: 500, unit: "g", normalPrice: 400, discountedPrice: 320, discount: 0, unitType: "kg" },
            // 2 kg of Beans (normalPrice 500/kg, no discount) => normal 1000, price 1000, disc 0
            { productId: 32, qty: 2, unit: "kg", normalPrice: 500, discountedPrice: null, discount: 0, unitType: "kg" },
          ]);
        }
        if (clean.startsWith("INSERT INTO processorders")) {
          return cb(null, { insertId: 601 });
        }
        if (clean.startsWith("INSERT INTO orderpackage")) {
          return cb(null, { insertId: 801 });
        }
        if (clean.startsWith("INSERT INTO orderadditionalitems")) {
          return cb(null, { insertId: 901 });
        }
        return cb(null, []);
      }),
    };

    db.collectionofficer.getConnection.mockImplementation((cb) => {
      cb(null, {
        release: jest.fn(),
        query: jest.fn((sql, _params, cb2) => {
          if (sql.includes("SELECT @new_inv_no")) return cb2(null, [{ inv_no: "INV-601" }]);
          return cb2(null, []);
        }),
      });
    });

    await orderDao.createProcessOrderWithTransactionDao(mainConn, {
      orderId: 200,
      sourceProcessOrderId: 600,
      resolveFromOrder: true,
      sheduleDate: "2026-12-30",
      isConfirmed: 0,
      skipQrCode: true,
    });

    const poInsert = executed.find((e) => e.sql.startsWith("INSERT INTO processorders"));
    // total = 1500 + (200 + 1000) + 250 = 2950
    // fullTotal = 1500 + (160 + 1000) + 250 = 2910
    // discount = 2950 - 2910 = 40
    // deliveryCharge = 250
    expect(poInsert.params.slice(-4)).toEqual([2950, 2910, 40, 250]);

    const pkgInserts = executed.filter((e) => e.sql.startsWith("INSERT INTO orderpackage"));
    expect(pkgInserts).toHaveLength(1);
    expect(pkgInserts[0].params).toEqual([601, 15, 1]);

    const itemInserts = executed.filter((e) => e.sql.startsWith("INSERT INTO orderadditionalitems"));
    expect(itemInserts).toHaveLength(2);
    expect(itemInserts[0].params).toEqual([601, 31, 500, "g", 200, 160, 40]);
    expect(itemInserts[1].params).toEqual([601, 32, 2, "kg", 1000, 1000, 0]);
  });

  test("Regular a-la-carte order (isPackage = 0) computes only additional items + deliveryCharge and never queries or inserts orderpackage", async () => {
    const executed = [];
    const mainConn = {
      query: jest.fn((sql, params, cb) => {
        const clean = sql.replace(/\s+/g, " ").trim();
        executed.push({ sql: clean, params });

        if (clean.includes("FROM orders WHERE id = ?")) {
          return cb(null, [
            { id: 300, userId: 11, ordType: "Regular", isPackage: 0, delivaryMethod: "Delivery" },
          ]);
        }
        if (clean.includes("FROM processorders WHERE orderId = ?")) {
          return cb(null, [
            { id: 700, paymentMethod: "Cash", deliveryCharge: 180 },
          ]);
        }
        if (clean.includes("FROM orderadditionalitems oai")) {
          return cb(null, [
            { productId: 40, qty: 250, unit: "g", normalPrice: 800, discountedPrice: 600, discount: 0, unitType: "kg" },
          ]);
        }
        if (clean.startsWith("INSERT INTO processorders")) {
          return cb(null, { insertId: 701 });
        }
        if (clean.startsWith("INSERT INTO orderadditionalitems")) {
          return cb(null, { insertId: 910 });
        }
        return cb(null, []);
      }),
    };

    db.collectionofficer.getConnection.mockImplementation((cb) => {
      cb(null, {
        release: jest.fn(),
        query: jest.fn((sql, _params, cb2) => {
          if (sql.includes("SELECT @new_inv_no")) return cb2(null, [{ inv_no: "INV-701" }]);
          return cb2(null, []);
        }),
      });
    });

    await orderDao.createProcessOrderWithTransactionDao(mainConn, {
      orderId: 300,
      sourceProcessOrderId: 700,
      resolveFromOrder: true,
      sheduleDate: "2026-12-30",
      isConfirmed: 0,
      skipQrCode: true,
    });

    expect(executed.some((e) => e.sql.includes("orderpackage"))).toBe(false);
    const poInsert = executed.find((e) => e.sql.startsWith("INSERT INTO processorders"));
    // 250g @ 800 normal = 200; @ 600 disc = 150; delivery = 180 => total=380, fullTotal=330, discount=50
    expect(poInsert.params.slice(-4)).toEqual([380, 330, 50, 180]);
  });

  test("confirmOrderWithLivePricesDao generates QR for current order, deducts packPrice from usedallocated if not yet deducted, and NEVER creates next recurring order during confirmation", async () => {
    const { executed, state } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("FROM processorders po INNER JOIN orders o") && clean.includes("FOR UPDATE")) {
        return cb(null, [
          {
            processOrderId: 801,
            invNo: "INV-801",
            qrCode: null,
            sheduleDate: "2026-12-17",
            actualOrderId: 400,
            paymentMethod: "Card",
            isPaid: 1,
            isConfirmed: 0,
            amount: 1590,
            moneyPaid: 1590,
            creditPaid: 0,
            isCoupon: 0,
            couponType: null,
            couponValue: 0,
            deliveryCharge: 0,
            curDlvrCharge: null,
            oldOrderFullTotal: 1590,
            delivaryMethod: "Delivery",
            orderApp: "Marketplace",
            ordType: "Subscription",
            sheduleType: "Once a Week",
            validityPeriod: 12,
            isPackage: 1,
            userId: 55,
          },
        ]);
      }
      if (clean.includes("FROM orderadditionalitems oai JOIN marketplaceitems")) return cb(null, []);
      if (clean.startsWith("UPDATE orderpackage SET packingStatus")) return cb(null, { affectedRows: 1 });
      if (clean.startsWith("SELECT packPrice FROM ordersubcriptions")) return cb(null, [{ packPrice: 1590 }]);
      if (clean.includes("COALESCE(SUM(op.qty), 1)")) return cb(null, [{ totalQty: 1 }]);
      if (clean.startsWith("UPDATE processorders SET amount = ?")) return cb(null, { affectedRows: 1 });
      if (clean.startsWith("UPDATE processorders SET qrCode = ?")) return cb(null, { affectedRows: 1 });
      if (clean.startsWith("UPDATE ordersubcriptions SET")) return cb(null, { affectedRows: 1 });
      return cb(null, []);
    });

    const result = await packageReviewDao.confirmOrderWithLivePricesDao({
      processOrderId: 801,
      userId: 55,
    });

    expect(state.committed).toBe(true);
    expect(state.rolledBack).toBe(false);
    expect(result.status).toBe(true);
    expect(result.nextOrder).toBeNull();
    // QR generated for confirmed order (INV-801) ONLY
    expect(generateAndUploadQRCode).toHaveBeenCalledTimes(1);
    expect(generateAndUploadQRCode).toHaveBeenCalledWith("INV-801", { throwOnError: true });

    const qrUpdate = executed.find((e) => e.sql.startsWith("UPDATE processorders SET qrCode = ?"));
    expect(qrUpdate.params).toEqual(["https://cdn.example.com/qr-INV-NEW.png", 801]);

    // Never creates the next scheduled order on confirmation
    expect(executed.some((e) => e.sql.startsWith("INSERT INTO processorders"))).toBe(false);

    // Deducts packPrice from usedallocated once without touching remainOrdCount
    const subUpdates = executed.filter((e) => e.sql.startsWith("UPDATE ordersubcriptions"));
    expect(subUpdates).toHaveLength(1);
    expect(subUpdates[0].sql).toContain("usedallocated");
    expect(subUpdates[0].sql).not.toContain("remainOrdCount");
  });

  test("Repeated confirmation (already confirmed / isConfirmed = 1) does not create duplicate recurring orders", async () => {
    const { executed } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("FOR UPDATE")) {
        return cb(null, [{ processOrderId: 801, invNo: "INV-801", isConfirmed: 1, userId: 55 }]);
      }
      return cb(null, []);
    });

    const repeatRes = await packageReviewDao.confirmOrderWithLivePricesDao({
      processOrderId: 801,
      userId: 55,
    });
    expect(repeatRes.alreadyConfirmed).toBe(true);
    expect(repeatRes.nextOrder).toBeNull();

    expect(executed.some((e) => e.sql.startsWith("INSERT INTO processorders"))).toBe(false);
    expect(executed.some((e) => e.sql.startsWith("UPDATE ordersubcriptions"))).toBe(false);
  });

  test("QR generation failure rolls back confirmation transaction without updating ordersubcriptions or creating next process order", async () => {
    generateAndUploadQRCode.mockRejectedValueOnce(new Error("S3 upload error"));

    const { executed, state } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("FROM processorders po INNER JOIN orders o") && clean.includes("FOR UPDATE")) {
        return cb(null, [
          {
            processOrderId: 810,
            invNo: "INV-810",
            qrCode: null,
            sheduleDate: "2026-12-17",
            actualOrderId: 410,
            paymentMethod: "Card",
            isPaid: 1,
            isConfirmed: 0,
            amount: 1190,
            moneyPaid: 1190,
            creditPaid: 0,
            isCoupon: 0,
            deliveryCharge: 0,
            oldOrderFullTotal: 1190,
            delivaryMethod: "Delivery",
            orderApp: "Marketplace",
            ordType: "Subscription",
            isPackage: 1,
            userId: 56,
          },
        ]);
      }
      if (clean.includes("FROM orderadditionalitems")) return cb(null, []);
      if (clean.startsWith("SELECT packPrice FROM ordersubcriptions")) return cb(null, [{ packPrice: 1190 }]);
      if (clean.includes("COALESCE(SUM(op.qty), 1)")) return cb(null, [{ totalQty: 1 }]);
      return cb(null, { affectedRows: 1 });
    });

    await expect(
      packageReviewDao.confirmOrderWithLivePricesDao({ processOrderId: 810, userId: 56 }),
    ).rejects.toThrow("S3 upload error");

    expect(state.rolledBack).toBe(true);
    expect(state.committed).toBe(false);
    expect(executed.some((e) => e.sql.startsWith("INSERT INTO processorders"))).toBe(false);
    expect(executed.some((e) => e.sql.startsWith("UPDATE ordersubcriptions"))).toBe(false);
  });

  test("Transaction failure inserting orderpackage rolls back processorders creation", async () => {
    const { state } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("SELECT @new_inv_no")) return cb(null, [{ inv_no: "INV-999" }]);
      if (clean.includes("FROM orders WHERE id = ?")) {
        return cb(null, [{ id: 420, userId: 12, ordType: "Regular", isPackage: 1, delivaryMethod: "Delivery" }]);
      }
      if (clean.includes("FROM processorders WHERE orderId = ?")) {
        return cb(null, [{ id: 900, paymentMethod: "Cash", deliveryCharge: 100 }]);
      }
      if (clean.includes("FROM orderpackage op") && clean.includes("marketplacepackages mp")) {
        return cb(null, [{ packageId: 12, qty: 1, packageFee: 1690 }]);
      }
      if (clean.includes("FROM orderadditionalitems")) return cb(null, []);
      if (clean.startsWith("INSERT INTO processorders")) return cb(null, { insertId: 901 });
      if (clean.startsWith("INSERT INTO orderpackage")) return cb(new Error("DB FK failure"));
      return cb(null, []);
    });

    // Run inside a real transaction wrapper via markOrderPaidDao confirming a Regular order? No, test with helper rollback directly:
    const conn = await new Promise((resolve) =>
      db.collectionofficer.getConnection((_, c) => resolve(c)),
    );
    await expect(
      new Promise((resolve, reject) => {
        conn.beginTransaction(async () => {
          try {
            await orderDao.createProcessOrderWithTransactionDao(conn, {
              orderId: 420,
              sourceProcessOrderId: 900,
              resolveFromOrder: true,
              sheduleDate: "2026-12-24",
              skipQrCode: true,
            });
            conn.commit(resolve);
          } catch (e) {
            conn.rollback(() => reject(e));
          }
        });
      }),
    ).rejects.toThrow("DB FK failure");
    expect(state.rolledBack).toBe(true);
    expect(state.committed).toBe(false);
  });

  test("cancelOrderDao and cancelOrderBeforeConfirmDao do NOT modify usedallocated, decrement remainOrdCount, create recurring orders, or double-refund subscription upfront payments", async () => {
    const poolQueries = [
      [{ processOrderId: 910, actualOrderId: 450, invNo: "INV-910" }],
      [{ processOrderId: 910, actualOrderId: 450, invNo: "INV-910" }],
    ];
    db.collectionofficer.query.mockImplementation((_sql, _params, cb) => {
      cb(null, poolQueries.shift() || []);
    });

    const runCancelEnv = () =>
      createFakeTxEnv((sql, _params, cb) => {
        const clean = sql.replace(/\s+/g, " ").trim();
        if (clean.includes("FROM processorders po INNER JOIN orders o") && clean.includes("FOR UPDATE")) {
          return cb(null, [
            {
              amount: 1190,
              creditPaid: 500,
              moneyPaid: 690,
              paymentMethod: "Card",
              isPaid: 1,
              status: "Ordered",
              isConfirmed: 0,
              fullTotal: 1190,
              ordType: "Subscription",
            },
          ]);
        }
        if (clean.includes("FROM ordersubcriptions") && clean.includes("FOR UPDATE")) {
          return cb(null, [{ packPrice: 1190, allocatedAmount: 61880, usedallocated: 61880 }]);
        }
        if (clean.startsWith("UPDATE processorders")) return cb(null, { affectedRows: 1 });
        return cb(null, []);
      });

    const env1 = runCancelEnv();
    const cancelRes1 = await packageReviewDao.cancelOrderDao({ processOrderId: 910, userId: 77 });
    expect(cancelRes1.status).toBe("Cancelled");
    expect(cancelRes1.refundCreditAmount).toBe(0);
    expect(env1.executed.some((e) => e.sql.startsWith("UPDATE ordersubcriptions"))).toBe(false);
    expect(env1.executed.some((e) => e.sql.startsWith("INSERT INTO processorders"))).toBe(false);
    expect(env1.executed.some((e) => e.sql.includes("UPDATE marketplaceusers SET creditBalance"))).toBe(false);

    const env2 = runCancelEnv();
    const cancelRes2 = await packageReviewDao.cancelOrderBeforeConfirmDao({ processOrderId: 910, userId: 77 });
    expect(cancelRes2.status).toBe("Cancelled");
    expect(cancelRes2.refundCreditAmount).toBe(0);
    expect(env2.executed.some((e) => e.sql.startsWith("UPDATE ordersubcriptions"))).toBe(false);
    expect(env2.executed.some((e) => e.sql.startsWith("INSERT INTO processorders"))).toBe(false);
    expect(env2.executed.some((e) => e.sql.includes("UPDATE marketplaceusers SET creditBalance"))).toBe(false);
  });

  test("payReminderOrderDao locks row, generates QR if missing on 0 -> 1, and does NOT create next recurring order", async () => {
    const { executed, state } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("collection_officer.processorders po") && clean.includes("FOR UPDATE")) {
        return cb(null, [
          {
            processOrderId: 951,
            invNo: "INV-951",
            qrCode: null,
            actualOrderId: 480,
            orderId: 480,
            fullTotal: 1590,
            amount: 0,
            moneyPaid: 0,
            creditPaid: 0,
            isPaid: 0,
            isConfirmed: 0,
            sheduleDate: "2026-12-17",
            deliveryCharge: 0,
            paymentMethod: "Card",
            isPackage: 1,
            isFinalizeImdt: 1,
            ordType: "Subscription",
            delivaryMethod: "Delivery",
            userId: 88,
          },
        ]);
      }
      if (clean.startsWith("UPDATE")) return cb(null, { affectedRows: 1 });
      return cb(null, []);
    });

    const reminderRes = await orderDao.payReminderOrderDao({ processOrderId: 951, userId: 88 });
    expect(reminderRes.success).toBe(true);
    expect(state.committed).toBe(true);
    expect(generateAndUploadQRCode).toHaveBeenCalledTimes(1);
    expect(generateAndUploadQRCode).toHaveBeenCalledWith("INV-951", { throwOnError: true });
    expect(executed.some((e) => e.sql.startsWith("INSERT INTO processorders"))).toBe(false);
    expect(executed.some((e) => e.sql.startsWith("UPDATE ordersubcriptions"))).toBe(false);
  });

  test("markOrderPaidDao uses transaction + FOR UPDATE, generates QR on 0 -> 1, and does NOT create next recurring order", async () => {
    const { executed, state } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("FROM processorders po LEFT JOIN orders o") && clean.includes("FOR UPDATE")) {
        return cb(null, [
          {
            processOrderId: 961,
            invNo: "INV-961",
            qrCode: "",
            actualOrderId: 490,
            orderId: 490,
            fullTotal: 1690,
            amount: 0,
            moneyPaid: 0,
            creditPaid: 0,
            isPaid: 0,
            isConfirmed: 0,
            sheduleDate: "2026-12-17",
            deliveryCharge: 200,
            paymentMethod: "Card",
            isPackage: 1,
            isFinalizeImdt: 1,
            ordType: "Regular",
            delivaryMethod: "Delivery",
            userId: 89,
          },
        ]);
      }
      if (clean.startsWith("UPDATE")) return cb(null, { affectedRows: 1 });
      return cb(null, []);
    });

    const ok = await orderDao.markOrderPaidDao("INV-961", 1690);
    expect(ok).toBe(true);
    expect(state.committed).toBe(true);
    expect(generateAndUploadQRCode).toHaveBeenCalledTimes(1);
    expect(generateAndUploadQRCode).toHaveBeenCalledWith("INV-961", { throwOnError: true });
    expect(executed.some((e) => e.sql.startsWith("INSERT INTO processorders"))).toBe(false);
    expect(executed.some((e) => e.sql.startsWith("UPDATE ordersubcriptions"))).toBe(false);
  });

  test("progressRecurringSubscriptionOnConfirmWithTransaction locates current confirming scheduleDate inside allSheduleDates and selects the immediately following date", async () => {
    const executed = [];
    const mainConn = {
      query: jest.fn((sql, params, cb) => {
        const clean = sql.replace(/\s+/g, " ").trim();
        executed.push({ sql: clean, params });

        if (clean.includes("FROM ordersubcriptions") && clean.includes("FOR UPDATE")) {
          return cb(null, [
            {
              id: 31,
              orderId: 510,
              allSheduleDates: JSON.stringify([
                "2026-12-17",
                "2026-12-24",
                "2026-12-31",
                "2027-01-07",
              ]),
              packPrice: 1190,
              allocatedAmount: 4760,
              usedallocated: 3570,
              ordCount: 4,
              remainOrdCount: 2,
              grpStatus: "Active",
            },
          ]);
        }
        if (clean.includes("DATE_FORMAT(sheduleDate, '%Y-%m-%d') = ?")) return cb(null, []);
        if (clean.includes("FROM orders WHERE id = ? LIMIT 1")) {
          return cb(null, [
            { id: 510, userId: 77, ordType: "Subscription", isPackage: 1, delivaryMethod: "Delivery" },
          ]);
        }
        if (clean.includes("FROM processorders WHERE orderId = ? ORDER BY id DESC")) {
          return cb(null, [
            { id: 1002, creditPaid: 0, moneyPaid: 1190, amount: 1190, isPaid: 1, paymentMethod: "Card", deliveryCharge: 0 },
          ]);
        }
        if (clean.includes("FROM orderpackage op WHERE op.orderId = ?")) {
          return cb(null, [{ packageId: 12, qty: 1 }]);
        }
        if (clean.startsWith("INSERT INTO processorders")) return cb(null, { insertId: 1003 });
        if (clean.startsWith("INSERT INTO orderpackage")) return cb(null, { insertId: 300 });
        if (clean.startsWith("UPDATE ordersubcriptions")) return cb(null, { affectedRows: 1 });
        return cb(null, []);
      }),
    };

    db.collectionofficer.getConnection.mockImplementation((cb) => {
      cb(null, {
        release: jest.fn(),
        query: jest.fn((sql, _params, cb2) => {
          if (sql.includes("SELECT @new_inv_no")) return cb2(null, [{ inv_no: "INV-1003" }]);
          return cb2(null, []);
        }),
      });
    });

    // Current confirming order has sheduleDate = 2026-12-24 (index 1 in array) => must select 2026-12-31 (index 2)
    const prog = await orderDao.progressRecurringSubscriptionOnConfirmWithTransaction(
      mainConn,
      {
        processOrderId: 1002,
        actualOrderId: 510,
        ordType: "Subscription",
        sheduleDate: new Date(2026, 11, 24),
        paymentMethod: "Card",
      },
    );

    expect(prog.progressed).toBe(true);
    expect(prog.nextScheduleDate).toBe("2026-12-31");
    expect(prog.nextProcessOrderId).toBe(1003);
  });

  test("Regular recurring order resolves deliveryCharge from deliverycharge table by orderhouse/orderapartment city when available", async () => {
    const executed = [];
    const mainConn = {
      query: jest.fn((sql, params, cb) => {
        const clean = sql.replace(/\s+/g, " ").trim();
        executed.push({ sql: clean, params });

        if (clean.includes("FROM orders WHERE id = ?")) {
          return cb(null, [
            { id: 520, userId: 11, ordType: "Regular", isPackage: 0, delivaryMethod: "Delivery" },
          ]);
        }
        if (clean.includes("FROM processorders WHERE orderId = ?")) {
          return cb(null, [
            { id: 1100, paymentMethod: "Cash", deliveryCharge: 0 },
          ]);
        }
        if (clean.includes("FROM deliverycharge d")) {
          return cb(null, [{ charge: 350 }]);
        }
        if (clean.includes("FROM orderadditionalitems oai")) {
          return cb(null, [
            { productId: 40, qty: 1, unit: "kg", normalPrice: 800, discountedPrice: 700, discount: 100, unitType: "kg" },
          ]);
        }
        if (clean.startsWith("INSERT INTO processorders")) return cb(null, { insertId: 1101 });
        if (clean.startsWith("INSERT INTO orderadditionalitems")) return cb(null, { insertId: 911 });
        return cb(null, []);
      }),
    };

    db.collectionofficer.getConnection.mockImplementation((cb) => {
      cb(null, {
        release: jest.fn(),
        query: jest.fn((sql, _params, cb2) => {
          if (sql.includes("SELECT @new_inv_no")) return cb2(null, [{ inv_no: "INV-1101" }]);
          return cb2(null, []);
        }),
      });
    });

    await orderDao.createProcessOrderWithTransactionDao(mainConn, {
      orderId: 520,
      sourceProcessOrderId: 1100,
      resolveFromOrder: true,
      sheduleDate: "2026-12-31",
      skipQrCode: true,
    });

    const poInsert = executed.find((e) => e.sql.startsWith("INSERT INTO processorders"));
    // 1kg @ 800 normal + 350 delivery = 1150; 1kg @ 700 disc + 350 = 1050; discount = 100; deliveryCharge = 350
    expect(poInsert.params.slice(-4)).toEqual([1150, 1050, 100, 350]);
  });

  test("cancelOrderDao on subscription order refunds only separately paid additional items above packPrice", async () => {
    db.collectionofficer.query.mockImplementation((_sql, _params, cb) => {
      cb(null, [{ processOrderId: 970, actualOrderId: 495, invNo: "INV-970" }]);
    });

    const { executed } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("FROM processorders po INNER JOIN orders o") && clean.includes("FOR UPDATE")) {
        return cb(null, [
          {
            amount: 1590,
            creditPaid: 0,
            moneyPaid: 1590,
            paymentMethod: "Card",
            isPaid: 1,
            status: "Ordered",
            isConfirmed: 0,
            fullTotal: 1590,
            ordType: "Subscription",
          },
        ]);
      }
      if (clean.includes("FROM ordersubcriptions") && clean.includes("FOR UPDATE")) {
        return cb(null, [{ packPrice: 1190, allocatedAmount: 61880, usedallocated: 61880 }]);
      }
      if (clean.startsWith("SELECT creditBalance")) return cb(null, [{ creditBalance: 400 }]);
      if (clean.startsWith("UPDATE processorders")) return cb(null, { affectedRows: 1 });
      return cb(null, { affectedRows: 1 });
    });

    const res = await packageReviewDao.cancelOrderDao({ processOrderId: 970, userId: 90 });
    expect(res.refundCreditAmount).toBe(400);
    const creditUpd = executed.find((e) => e.sql.includes("UPDATE marketplaceusers SET creditBalance"));
    expect(creditUpd.params).toEqual([400, 90]);
    expect(executed.some((e) => e.sql.startsWith("UPDATE ordersubcriptions"))).toBe(false);
  });

  test("getOrdersForSheduleDate returns One Time processorders (isRecurring=false) and active unpaused recurring orders from ordersubcriptions (isRecurring=true)", async () => {
    const promiseQueries = [
      // 1. Existing unconfirmed One Time order
      [
        [
          {
            orderId: 610,
            userId: 33,
            fullName: "Alice",
            isPackage: 0,
            isFinalizeImdt: 0,
            ordType: "Regular",
            sheduleType: "One Time",
            total: 450,
            createdAt: "2026-12-12",
            processOrderId: 1201,
            invNo: "INV-1201",
            sheduleDate: "2026-12-17",
            status: "Ordered",
            isFinalized: 0,
            isConfirmed: 0,
            orderType: "ala carte",
          },
        ],
      ],
      // 2. Recurring subscription matched via ordersubcriptions.allSheduleDates & excluded if paused
      [
        [
          {
            orderId: 611,
            userId: 33,
            fullName: "Alice",
            isPackage: 1,
            isFinalizeImdt: 1,
            ordType: "Subscription",
            sheduleType: "Once a Week",
            createdAt: "2026-12-01",
            subscriptionId: 41,
            packPrice: 1190,
            remainOrdCount: 10,
            grpStatus: "Active",
            targetSheduleDate: "2026-12-18",
            isHaveProcessordrId: null,
            existingInvNo: null,
            existingIsConfirmed: null,
            existingStatus: null,
          },
        ],
      ],
    ];

    db.collectionofficer.promise = jest.fn(() => ({
      query: jest.fn(async () => promiseQueries.shift() || [[]]),
    }));

    const out = await orderDao.getOrdersForSheduleDate("2026-12-17", 33, "2026-12-18");
    expect(out.count).toBe(2);
    expect(out.orders[0]).toEqual(
      expect.objectContaining({
        orderId: 610,
        processOrderId: 1201,
        isRecurring: false,
      }),
    );
    expect(out.orders[1]).toEqual(
      expect.objectContaining({
        orderId: 611,
        processOrderId: null,
        isHaveProcessordrId: null,
        sheduleDate: "2026-12-18",
        isRecurring: true,
        orderType: "subscription",
      }),
    );
  });

  test("getSubscriptionDeliveryConfirmationDao builds preview from template order when processorders row does not exist yet", async () => {
    db.collectionofficer.promise = jest.fn(() => ({
      query: jest.fn(async (sql) => {
        const clean = sql.replace(/\s+/g, " ").trim();
        if (clean.includes("FROM collection_officer.orders o")) {
          return [[{ id: 700, userId: 44, ordType: "Subscription", isPackage: 1, delivaryMethod: "Delivery", packPrice: 1190 }]];
        }
        if (clean.includes("FROM collection_officer.orderpauseddates")) return [[]];
        if (clean.includes("FROM collection_officer.processorders WHERE orderId = ? AND DATE_FORMAT")) return [[]];
        if (clean.includes("SELECT MIN(p2.id)")) return [[{ id: 1301, deliveryCharge: 0, sheduleTime: "08:00 AM - 12:00 PM" }]];
        return [[]];
      }),
    }));

    const origById = orderDao.getRetailOrderByIdDao;
    const origPkg = orderDao.getOrderPackageDetailsDao;
    const origItems = orderDao.getOrderAdditionalItemsDao;

    orderDao.getRetailOrderByIdDao = jest.fn().mockResolvedValue({
      id: 1301,
      orderId: 700,
      ordType: "Subscription",
      delivaryMethod: "Delivery",
      sheduleTime: "08:00 AM - 12:00 PM",
      fullTotal: 1190,
      total: 1190,
    });
    orderDao.getOrderPackageDetailsDao = jest.fn().mockResolvedValue([
      { packageId: 12, displayName: "Veggie Pack", productPrice: 1190, priceNum: 1190, packageQty: 1 },
    ]);
    orderDao.getOrderAdditionalItemsDao = jest.fn().mockResolvedValue([]);

    try {
      const data = await orderDao.getSubscriptionDeliveryConfirmationDao({
        orderId: 700,
        sheduleDate: "2026-12-18",
        userId: 44,
        buyerType: "Retail",
      });

      expect(data.processOrderId).toBeNull();
      expect(data.invoiceNumber).toBeNull();
      expect(data.isConfirmed).toBe(false);
      expect(data.statusLabel).toBe("Ready to Confirm");
      expect(data.subscriptionDelivery).toEqual({ orderId: 700, sheduleDate: "2026-12-18" });
      expect(data.order.processOrderId).toBeNull();
      expect(data.order.sheduleDate).toBe("2026-12-18");
      expect(data.packages).toHaveLength(1);
    } finally {
      orderDao.getRetailOrderByIdDao = origById;
      orderDao.getOrderPackageDetailsDao = origPkg;
      orderDao.getOrderAdditionalItemsDao = origItems;
    }
  });

  test("confirmOrderWithLivePricesDao creates & confirms scheduled delivery when processOrderId is null and (orderId, sheduleDate) is provided", async () => {
    const { executed, state } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("SELECT @new_inv_no")) return cb(null, [{ inv_no: "INV-1401" }]);
      if (clean.includes("generate_invoice_number")) return cb(null, []);
      if (clean.includes("FROM processorders po INNER JOIN orders o") && clean.includes("DATE_FORMAT(po.sheduleDate")) {
        return cb(null, []);
      }
      if (clean.includes("FROM orders WHERE id = ? AND (userId = ? OR ? IS NULL)")) {
        return cb(null, [{ id: 705, userId: 44, ordType: "Subscription", isPackage: 1, delivaryMethod: "Delivery" }]);
      }
      if (clean.includes("SELECT MIN(id) AS templateId")) return cb(null, [{ templateId: 1301 }]);
      if (clean.includes("SELECT id FROM ordersubcriptions")) return cb(null, [{ id: 50 }]);
      if (clean.includes("FROM orders WHERE id = ? LIMIT 1")) {
        return cb(null, [{ id: 705, userId: 44, ordType: "Subscription", isPackage: 1, delivaryMethod: "Delivery" }]);
      }
      if (clean.includes("FROM processorders WHERE orderId = ? ORDER BY id DESC")) {
        return cb(null, [{ id: 1301, creditPaid: 0, moneyPaid: 1190, amount: 1190, isPaid: 1, paymentMethod: "Card", deliveryCharge: 0 }]);
      }
      if (clean.includes("FROM ordersubcriptions WHERE orderId = ? LIMIT 1 FOR UPDATE")) {
        return cb(null, [{ id: 50, orderId: 705, packPrice: 1190, allocatedAmount: 3570, usedallocated: 2380, ordCount: 3, remainOrdCount: 2, grpStatus: "Active" }]);
      }
      if (clean.includes("FROM orderpackage op WHERE op.orderId = ?")) return cb(null, [{ packageId: 12, qty: 1 }]);
      if (clean.startsWith("INSERT INTO processorders")) return cb(null, { insertId: 1401 });
      if (clean.startsWith("INSERT INTO orderpackage")) return cb(null, { insertId: 400 });
      if (clean.startsWith("UPDATE ordersubcriptions")) return cb(null, { affectedRows: 1 });
      return cb(null, []);
    });

    const result = await packageReviewDao.confirmOrderWithLivePricesDao({
      orderId: 705,
      processOrderId: null,
      sheduleDate: "2026-12-18",
      userId: 44,
    });

    expect(state.committed).toBe(true);
    expect(result.status).toBe(true);
    expect(result.processOrderId).toBe(1401);
    expect(result.invNo).toBe("INV-1401");
    expect(result.nextOrder).toBeNull();
    expect(generateAndUploadQRCode).toHaveBeenCalledWith("INV-1401");
    expect(executed.filter((e) => e.sql.startsWith("INSERT INTO processorders"))).toHaveLength(1);
    const subUpd = executed.find((e) => e.sql.startsWith("UPDATE ordersubcriptions"));
    expect(subUpd).toBeTruthy();
    expect(subUpd.sql).toContain("usedallocated");
    expect(subUpd.sql).toContain("remainOrdCount");
  });

  test("confirmOrderWithLivePricesDao creates & confirms missing Regular (isPackage=1) recurring delivery via shared flow, deducting packPrice from usedallocated without decrementing remainOrdCount", async () => {
    const { executed, state } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("SELECT @new_inv_no")) return cb(null, [{ inv_no: "INV-1501" }]);
      if (clean.includes("generate_invoice_number")) return cb(null, []);
      if (clean.includes("FROM processorders po INNER JOIN orders o") && clean.includes("DATE_FORMAT(po.sheduleDate")) {
        return cb(null, []);
      }
      if (clean.includes("FROM orders WHERE id = ? AND (userId = ? OR ? IS NULL)")) {
        return cb(null, [{ id: 710, userId: 45, ordType: "Regular", isPackage: 1, delivaryMethod: "Delivery" }]);
      }
      if (clean.includes("SELECT MIN(id) AS templateId")) return cb(null, [{ templateId: 1310 }]);
      if (clean.includes("FROM orders WHERE id = ? LIMIT 1")) {
        return cb(null, [{ id: 710, userId: 45, ordType: "Regular", isPackage: 1, delivaryMethod: "Delivery" }]);
      }
      if (clean.includes("FROM processorders WHERE orderId = ? ORDER BY id DESC")) {
        return cb(null, [{ id: 1310, paymentMethod: "Cash", deliveryCharge: 200 }]);
      }
      if (clean.includes("FROM orderpackage op") && clean.includes("marketplacepackages mp")) {
        return cb(null, [{ packageId: 12, qty: 1, packageFee: 1690 }]);
      }
      if (clean.includes("FROM orderadditionalitems oai")) return cb(null, []);
      if (clean.startsWith("INSERT INTO processorders")) return cb(null, { insertId: 1501 });
      if (clean.startsWith("INSERT INTO orderpackage")) return cb(null, { insertId: 410 });
      if (clean.startsWith("UPDATE ordersubcriptions")) return cb(null, { affectedRows: 1 });
      return cb(null, []);
    });

    const result = await packageReviewDao.confirmOrderWithLivePricesDao({
      orderId: 710,
      processOrderId: null,
      sheduleDate: "2026-12-18",
      userId: 45,
    });

    expect(state.committed).toBe(true);
    expect(result.status).toBe(true);
    expect(result.processOrderId).toBe(1501);
    expect(result.invNo).toBe("INV-1501");
    expect(result.nextOrder).toBeNull();
    expect(generateAndUploadQRCode).toHaveBeenCalledWith("INV-1501");
    expect(executed.filter((e) => e.sql.startsWith("INSERT INTO processorders"))).toHaveLength(1);
    const subUpd = executed.find((e) => e.sql.startsWith("UPDATE ordersubcriptions"));
    expect(subUpd).toBeTruthy();
    expect(subUpd.sql).toContain("usedallocated");
    expect(subUpd.sql).not.toContain("remainOrdCount");
  });

  test("getPausedDatesDao retrieves orderpauseddates records and computes nextOrderDate + confirmDate (nextOrderDate - 3 days)", async () => {
    const promiseQueries = [
      [
        [
          {
            orderId: 800,
            grpStatus: "Paused",
            allSheduleDates: JSON.stringify([
              "2026-12-23",
              "2026-12-30",
              "2027-01-06",
              "2027-01-13",
              "2027-01-20",
            ]),
            lastSheduleDate: "2027-01-20",
          },
        ],
      ],
      [
        [
          { id: 1, orderId: 800, pauseDate: "2026-12-23" },
          { id: 2, orderId: 800, pauseDate: "2026-12-30" },
          { id: 3, orderId: 800, pauseDate: "2027-01-06" },
        ],
      ],
    ];
    db.collectionofficer.promise = jest.fn(() => ({
      query: jest.fn(async () => promiseQueries.shift() || [[]]),
    }));

    const out = await orderDao.getPausedDatesDao(800, 33);
    expect(out.groupStatus).toBe("Paused");
    expect(out.pausedDates).toEqual(["2026-12-23", "2026-12-30", "2027-01-06"]);
    expect(out.records).toHaveLength(3);
    expect(out.nextOrderDate).toBe("2027-01-13");
    expect(out.confirmDate).toBe("2027-01-10");
  });

  test("getPausedDatesDao returns null nextOrderDate and confirmDate when paused until final delivery date", async () => {
    const promiseQueries = [
      [
        [
          {
            orderId: 801,
            grpStatus: "Paused",
            allSheduleDates: JSON.stringify([
              "2026-12-23",
              "2026-12-30",
              "2027-01-06",
            ]),
            lastSheduleDate: "2027-01-06",
          },
        ],
      ],
      [
        [
          { id: 4, orderId: 801, pauseDate: "2026-12-23" },
          { id: 5, orderId: 801, pauseDate: "2026-12-30" },
          { id: 6, orderId: 801, pauseDate: "2027-01-06" },
        ],
      ],
    ];
    db.collectionofficer.promise = jest.fn(() => ({
      query: jest.fn(async () => promiseQueries.shift() || [[]]),
    }));

    const out = await orderDao.getPausedDatesDao(801, 33);
    expect(out.groupStatus).toBe("Paused");
    expect(out.nextOrderDate).toBeNull();
    expect(out.confirmDate).toBeNull();
  });

  test("cancelSubscriptionDao updates ordersubcriptions grpStatus/cancelFee, updates marketplaceusers.creditBalance, and inserts subcriptiontransaction inside transaction", async () => {
    const queries = [];
    const mockConn = {
      beginTransaction: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      release: jest.fn(),
      query: jest.fn(async (sql, params) => {
        const clean = sql.replace(/\s+/g, " ").trim();
        queries.push({ sql: clean, params });
        if (clean.includes("FROM orders o JOIN ordersubcriptions os")) {
          return [[{ orderId: 900, grpStatus: "Active", usedallocated: "5000.00" }]];
        }
        return [{ affectedRows: 1 }];
      }),
    };
    db.collectionofficer.promise = jest.fn(() => ({
      getConnection: jest.fn(async () => mockConn),
    }));

    const out = await orderDao.cancelSubscriptionDao(900, 33);
    expect(out).toEqual({
      orderId: "900",
      status: "Cancelled",
      grpStatus: "Cancelled",
      cancelFee: 2000,
      usedAllocated: 5000,
      amount: 3000,
      refundAmount: 3000,
    });
    expect(mockConn.commit).toHaveBeenCalledTimes(1);
    expect(mockConn.rollback).not.toHaveBeenCalled();

    const upd = queries.find((q) => q.sql.startsWith("UPDATE ordersubcriptions"));
    expect(upd).toBeTruthy();
    expect(upd.params).toEqual(["Cancelled", 2000, 900]);

    const userUpd = queries.find((q) => q.sql.startsWith("UPDATE marketplaceusers"));
    expect(userUpd).toBeTruthy();
    expect(userUpd.sql).toContain("creditBalance = COALESCE(creditBalance, 0) + ?");
    expect(userUpd.params).toEqual([3000, 33]);

    const txIns = queries.find((q) => q.sql.startsWith("INSERT INTO subcriptiontransaction"));
    expect(txIns).toBeTruthy();
    expect(txIns.params).toEqual([
      900,
      "The total amount for the returned, paused and cancelled orders.",
      3000,
    ]);

    const lastQuery = queries[queries.length - 1];
    expect(lastQuery.sql).toBe("UPDATE ordersubcriptions SET usedallocated = 0 WHERE orderId = ?");
    expect(lastQuery.params).toEqual([900]);
  });

  test("cancelSubscriptionDao handles usedallocated < cancelFee with exact negative difference", async () => {
    const queries = [];
    const mockConn = {
      beginTransaction: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      release: jest.fn(),
      query: jest.fn(async (sql, params) => {
        const clean = sql.replace(/\s+/g, " ").trim();
        queries.push({ sql: clean, params });
        if (clean.includes("FROM orders o JOIN ordersubcriptions os")) {
          return [[{ orderId: 902, grpStatus: "Active", usedallocated: "500.00" }]];
        }
        return [{ affectedRows: 1 }];
      }),
    };
    db.collectionofficer.promise = jest.fn(() => ({
      getConnection: jest.fn(async () => mockConn),
    }));

    const out = await orderDao.cancelSubscriptionDao(902, 33);
    expect(out.usedAllocated).toBe(500);
    expect(out.amount).toBe(-1500);
    expect(out.refundAmount).toBe(-1500);

    const userUpd = queries.find((q) => q.sql.startsWith("UPDATE marketplaceusers"));
    expect(userUpd.params).toEqual([-1500, 33]);

    const txIns = queries.find((q) => q.sql.startsWith("INSERT INTO subcriptiontransaction"));
    expect(txIns.params).toEqual([
      902,
      "The total amount for the returned, paused and cancelled orders.",
      -1500,
    ]);

    const lastQuery = queries[queries.length - 1];
    expect(lastQuery.sql).toBe("UPDATE ordersubcriptions SET usedallocated = 0 WHERE orderId = ?");
    expect(lastQuery.params).toEqual([902]);
  });

  test("cancelOrderBeforeConfirmDao inserts returncanceltransaction when isPaid=1 even if refundCreditAmount=0 (card-only or subscription)", async () => {
    db.collectionofficer.query.mockImplementation((_sql, _params, cb) => {
      cb(null, [{ processOrderId: 950, actualOrderId: 480, invNo: "INV-950" }]);
    });

    const envCard = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("FROM processorders po INNER JOIN orders o") && clean.includes("FOR UPDATE")) {
        return cb(null, [
          {
            amount: 485,
            creditPaid: 0,
            moneyPaid: 485,
            paymentMethod: "Card",
            isPaid: 1,
            status: "Ordered",
            isConfirmed: 0,
            fullTotal: 485,
            ordType: "Regular",
          },
        ]);
      }
      if (clean.startsWith("UPDATE processorders")) return cb(null, { affectedRows: 1 });
      if (clean.startsWith("INSERT INTO returncanceltransaction")) return cb(null, { insertId: 1 });
      return cb(null, []);
    });

    const resCard = await packageReviewDao.cancelOrderBeforeConfirmDao({ processOrderId: 950, userId: 77 });
    expect(resCard.status).toBe("Cancelled");
    const rctCard = envCard.executed.find((e) => e.sql.startsWith("INSERT INTO returncanceltransaction"));
    expect(rctCard).toBeTruthy();
    expect(rctCard.params).toEqual([950, 485, "The customer voluntarily cancelled the order."]);

    // isPaid = 0 should NOT insert into returncanceltransaction
    db.collectionofficer.query.mockImplementation((_sql, _params, cb) => {
      cb(null, [{ processOrderId: 951, actualOrderId: 481, invNo: "INV-951" }]);
    });
    const envUnpaid = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("FROM processorders po INNER JOIN orders o") && clean.includes("FOR UPDATE")) {
        return cb(null, [
          {
            amount: 0,
            creditPaid: 0,
            moneyPaid: 0,
            paymentMethod: "Cash",
            isPaid: 0,
            status: "Ordered",
            isConfirmed: 0,
            fullTotal: 485,
            ordType: "Regular",
          },
        ]);
      }
      if (clean.startsWith("UPDATE processorders")) return cb(null, { affectedRows: 1 });
      return cb(null, []);
    });

    const resUnpaid = await packageReviewDao.cancelOrderBeforeConfirmDao({ processOrderId: 951, userId: 77 });
    expect(resUnpaid.status).toBe("Cancelled");
    expect(envUnpaid.executed.some((e) => e.sql.startsWith("INSERT INTO returncanceltransaction"))).toBe(false);
  });

  test("cancelOrderBeforeConfirmDao records returncanceltransaction for Card+Wallet order using full paid amount", async () => {
    db.collectionofficer.query.mockImplementation((_sql, _params, cb) => {
      cb(null, [{ processOrderId: 952, actualOrderId: 482, invNo: "INV-952" }]);
    });

    const envMixed = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("FROM processorders po INNER JOIN orders o") && clean.includes("FOR UPDATE")) {
        return cb(null, [
          {
            amount: 300,
            creditPaid: 100,
            moneyPaid: 200,
            paymentMethod: "Card",
            isPaid: 1,
            status: "Ordered",
            isConfirmed: 0,
            fullTotal: 300,
            ordType: "Regular",
          },
        ]);
      }
      if (clean.startsWith("UPDATE processorders")) return cb(null, { affectedRows: 1 });
      if (clean.startsWith("UPDATE marketplaceusers")) return cb(null, { affectedRows: 1 });
      if (clean.includes("SELECT creditBalance FROM marketplaceusers")) return cb(null, [{ creditBalance: 100 }]);
      if (clean.startsWith("INSERT INTO returncanceltransaction")) return cb(null, { insertId: 2 });
      return cb(null, []);
    });

    const resMixed = await packageReviewDao.cancelOrderBeforeConfirmDao({ processOrderId: 952, userId: 77 });
    expect(resMixed.status).toBe("Cancelled");
    expect(resMixed.refundCreditAmount).toBe(100);
    const rctMixed = envMixed.executed.find((e) => e.sql.startsWith("INSERT INTO returncanceltransaction"));
    expect(rctMixed).toBeTruthy();
    expect(rctMixed.params).toEqual([952, 300, "The customer voluntarily cancelled the order."]);
  });

  test("cancelSubscriptionDao rejects already Cancelled or Finished subscription with 409 and rolls back", async () => {
    const mockConn = {
      beginTransaction: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      release: jest.fn(),
      query: jest.fn(async () => [[{ orderId: 901, grpStatus: "Finished" }]]),
    };
    db.collectionofficer.promise = jest.fn(() => ({
      getConnection: jest.fn(async () => mockConn),
    }));

    await expect(orderDao.cancelSubscriptionDao(901, 33)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(mockConn.rollback).toHaveBeenCalledTimes(1);
    expect(mockConn.commit).not.toHaveBeenCalled();
  });

  test("confirmOrderWithLivePricesDao updates creditPaid and refunds difference to marketplaceusers.creditBalance when total decreases below paid credit amount", async () => {
    const { executed, state } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("FROM processorders po INNER JOIN orders o") && clean.includes("FOR UPDATE")) {
        return cb(null, [
          {
            processOrderId: 1601,
            invNo: "INV-1601",
            qrCode: "https://cdn.example.com/qr.png",
            sheduleDate: "2026-12-19",
            actualOrderId: 910,
            paymentMethod: "Card",
            isPaid: 1,
            isConfirmed: 0,
            amount: 1000,
            moneyPaid: 0,
            creditPaid: 1000,
            oldTotal: 1100,
            oldFullTotal: 1000,
            oldDiscount: 100,
            isCoupon: 0,
            couponType: null,
            couponValue: 0,
            deliveryCharge: 0,
            curDlvrCharge: null,
            delivaryMethod: "Delivery",
            ordType: "Regular",
            isPackage: 0,
            userId: 77,
          },
        ]);
      }
      if (clean.includes("FROM orderadditionalitems oai")) {
        // 1kg @ 800 normal, 700 discounted => newOrderTotal=800, newFullTotal=700, newDiscount=100
        return cb(null, [
          { id: 1, productId: 50, qty: 1, unit: "kg", normalPrice: 800, discountedPrice: 700, discount: 100, unitType: "kg" },
        ]);
      }
      if (clean.startsWith("UPDATE")) return cb(null, { affectedRows: 1 });
      return cb(null, []);
    });

    const result = await packageReviewDao.confirmOrderWithLivePricesDao({
      processOrderId: 1601,
      userId: 77,
    });

    expect(state.committed).toBe(true);
    expect(result.fullTotal).toBe(700);
    expect(result.discount).toBe(100);
    expect(result.total).toBe(800);

    const poUpd = executed.find((e) => e.sql.startsWith("UPDATE processorders SET total = ?"));
    expect(poUpd).toBeTruthy();
    // total=800, fullTotal=700, discount=100, amount=700, creditPaid=700, moneyPaid=0
    expect(poUpd.params.slice(0, 6)).toEqual([800, 700, 100, 700, 700, 0]);

    const creditUpd = executed.find((e) => e.sql.includes("UPDATE marketplaceusers SET creditBalance = creditBalance + ?"));
    expect(creditUpd).toBeTruthy();
    expect(creditUpd.params).toEqual([300, 77]);
  });

  test("confirmOrderWithLivePricesDao updates creditPaid, moneyPaid, total, fullTotal, and discount when total increases (even after markOrderPaidDao already set isConfirmed=1)", async () => {
    const { executed, state } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("FROM processorders po INNER JOIN orders o") && clean.includes("FOR UPDATE")) {
        return cb(null, [
          {
            processOrderId: 1602,
            invNo: "INV-1602",
            qrCode: "https://cdn.example.com/qr.png",
            sheduleDate: "2026-12-19",
            actualOrderId: 911,
            paymentMethod: "Card",
            isPaid: 1,
            isConfirmed: 1, // e.g., markOrderPaidDao webhook fired before confirmOrderWithLivePrices
            amount: 1000,
            moneyPaid: 400,
            creditPaid: 600,
            oldTotal: 1050,
            oldFullTotal: 1000,
            oldDiscount: 50,
            isCoupon: 0,
            couponType: null,
            couponValue: 0,
            deliveryCharge: 0,
            curDlvrCharge: null,
            delivaryMethod: "Delivery",
            ordType: "Regular",
            isPackage: 0,
            userId: 78,
          },
        ]);
      }
      if (clean.includes("FROM orderadditionalitems oai")) {
        // 1kg @ 1500 normal, 1300 discounted => total=1500, fullTotal=1300, discount=200
        return cb(null, [
          { id: 2, productId: 51, qty: 1, unit: "kg", normalPrice: 1500, discountedPrice: 1300, discount: 200, unitType: "kg" },
        ]);
      }
      if (clean.startsWith("UPDATE")) return cb(null, { affectedRows: 1 });
      return cb(null, []);
    });

    const result = await packageReviewDao.confirmOrderWithLivePricesDao({
      processOrderId: 1602,
      userId: 78,
      newTotal: 1300,
      isPaid: 1,
    });

    expect(state.committed).toBe(true);
    expect(result.status).toBe(true);
    expect(result.total).toBe(1500);
    expect(result.fullTotal).toBe(1300);
    expect(result.discount).toBe(200);
    expect(result.creditPaid).toBe(600);
    expect(result.moneyPaid).toBe(700);

    const poUpd = executed.find((e) => e.sql.startsWith("UPDATE processorders SET total = ?"));
    expect(poUpd).toBeTruthy();
    expect(poUpd.params).toEqual([1500, 1300, 200, 1300, 600, 700, 1602]);
    expect(executed.some((e) => e.sql.includes("UPDATE marketplaceusers SET creditBalance"))).toBe(false);
  });

  test("cancelOrderBeforeConfirmDao cancels 2nd+ recurring delivery date (processOrderId=null, sheduleDate) even when Order #1 is already confirmed/cancelled, without updating ordersubcriptions", async () => {
    db.collectionofficer.query.mockImplementation((_sql, _params, cb) => {
      // No processorders row exists yet for the 2nd recurring date ("2026-12-26")
      cb(null, []);
    });

    const { executed, state } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("SELECT @new_inv_no")) return cb(null, [{ inv_no: "INV-1701" }]);
      if (clean.includes("generate_invoice_number")) return cb(null, []);
      if (clean.includes("DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') = ?")) return cb(null, []);
      if (clean.includes("FROM orders WHERE id = ? AND userId = ? LIMIT 1 FOR UPDATE")) {
        return cb(null, [{ id: 920, userId: 66, ordType: "Subscription", isPackage: 1 }]);
      }
      if (clean.includes("SELECT MIN(id) AS templateId FROM processorders")) {
        return cb(null, [{ templateId: 1700 }]);
      }
      if (clean.includes("FROM orders WHERE id = ? LIMIT 1")) {
        return cb(null, [{ id: 920, userId: 66, ordType: "Subscription", isPackage: 1, delivaryMethod: "Delivery" }]);
      }
      if (clean.includes("FROM processorders WHERE orderId = ? ORDER BY id DESC")) {
        return cb(null, [{ id: 1700, creditPaid: 0, moneyPaid: 1190, amount: 1190, isPaid: 1, paymentMethod: "Card", deliveryCharge: 0 }]);
      }
      if (clean.includes("FROM ordersubcriptions WHERE orderId = ? LIMIT 1 FOR UPDATE")) {
        return cb(null, [{ id: 60, orderId: 920, packPrice: 1190, allocatedAmount: 4760, usedallocated: 3570, ordCount: 4, remainOrdCount: 3, grpStatus: "Active" }]);
      }
      if (clean.includes("FROM orderpackage op WHERE op.orderId = ?")) {
        return cb(null, [{ packageId: 12, qty: 1 }]);
      }
      if (clean.startsWith("INSERT INTO processorders")) return cb(null, { insertId: 1701 });
      if (clean.startsWith("INSERT INTO orderpackage")) return cb(null, { insertId: 500 });
      if (clean.startsWith("UPDATE processorders")) return cb(null, { affectedRows: 1 });
      return cb(null, []);
    });

    const res = await packageReviewDao.cancelOrderBeforeConfirmDao({
      orderId: 920,
      processOrderId: null,
      sheduleDate: "2026-12-26",
      userId: 66,
    });

    expect(state.committed).toBe(true);
    expect(res.status).toBe("Cancelled");
    expect(res.processOrderId).toBe(1701);
    expect(res.refundCreditAmount).toBe(0);
    expect(executed.some((e) => e.sql.startsWith("INSERT INTO processorders"))).toBe(true);
    expect(executed.some((e) => e.sql.startsWith("UPDATE ordersubcriptions"))).toBe(false);
    expect(executed.some((e) => e.sql.includes("UPDATE marketplaceusers SET creditBalance"))).toBe(false);
  });
});
