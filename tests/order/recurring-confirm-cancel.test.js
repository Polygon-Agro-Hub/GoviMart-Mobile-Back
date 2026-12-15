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

  test("confirmOrderWithLivePricesDao generates QR for current order, finds current scheduleDate in allSheduleDates to select next date, creates next recurring order without QR, and decrements ordersubcriptions once", async () => {
    const subRow = {
      id: 9,
      orderId: 400,
      lastSheduleDate: "2027-03-04",
      allSheduleDates: JSON.stringify(["2026-12-17", "2026-12-24", "2026-12-31"]),
      allocatedAmount: 4770,
      usedallocated: 4770,
      packPrice: 1590,
      ordCount: 3,
      remainOrdCount: 2,
      grpStatus: "Active",
    };

    const { executed, state } = createFakeTxEnv((sql, params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("SELECT @new_inv_no")) return cb(null, [{ inv_no: "INV-802" }]);
      if (clean.includes("generate_invoice_number")) return cb(null, []);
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
      if (clean.includes("FROM ordersubcriptions WHERE orderId = ? LIMIT 1 FOR UPDATE")) {
        return cb(null, [subRow]);
      }
      if (clean.includes("DATE_FORMAT(sheduleDate, '%Y-%m-%d') = ?")) return cb(null, []);
      if (clean.includes("FROM orders WHERE id = ? LIMIT 1")) {
        return cb(null, [{ id: 400, userId: 55, ordType: "Subscription", isPackage: 1, delivaryMethod: "Delivery" }]);
      }
      if (clean.includes("FROM processorders WHERE orderId = ? ORDER BY id DESC")) {
        return cb(null, [{ id: 801, creditPaid: 0, moneyPaid: 1590, amount: 1590, isPaid: 1, paymentMethod: "Card", deliveryCharge: 0 }]);
      }
      if (clean.includes("FROM orderpackage op WHERE op.orderId = ?")) {
        return cb(null, [{ packageId: 12, qty: 1 }]);
      }
      if (clean.startsWith("INSERT INTO processorders")) return cb(null, { insertId: 802 });
      if (clean.startsWith("INSERT INTO orderpackage")) return cb(null, { insertId: 99 });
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
    // QR generated for confirmed order (INV-801) ONLY, never for next recurring order (INV-802)
    expect(generateAndUploadQRCode).toHaveBeenCalledTimes(1);
    expect(generateAndUploadQRCode).toHaveBeenCalledWith("INV-801", { throwOnError: true });

    const qrUpdate = executed.find((e) => e.sql.startsWith("UPDATE processorders SET qrCode = ?"));
    expect(qrUpdate.params).toEqual(["https://cdn.example.com/qr-INV-NEW.png", 801]);

    const nextInsert = executed.find((e) => e.sql.startsWith("INSERT INTO processorders"));
    expect(nextInsert).toBeTruthy();
    // nextIndex = 3 - 2 = 1 => "2026-12-24", qrCode = null
    expect(nextInsert.params[9]).toBeNull();
    const schedDate = nextInsert.params[10];
    const schedYmd = `${schedDate.getFullYear()}-${String(schedDate.getMonth() + 1).padStart(2, "0")}-${String(schedDate.getDate()).padStart(2, "0")}`;
    expect(schedYmd).toBe("2026-12-24");

    const subUpdates = executed.filter((e) => e.sql.startsWith("UPDATE ordersubcriptions"));
    expect(subUpdates).toHaveLength(1);
  });

  test("Repeated confirmation (already confirmed / isConfirmed = 1) does not create duplicate recurring orders", async () => {
    const { executed } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("FOR UPDATE")) {
        return cb(null, [{ processOrderId: 801, invNo: "INV-801", isConfirmed: 1, userId: 55 }]);
      }
      return cb(null, []);
    });

    await expect(
      packageReviewDao.confirmOrderWithLivePricesDao({ processOrderId: 801, userId: 55 }),
    ).rejects.toThrow("This order has already been confirmed.");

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

  test("payReminderOrderDao and markOrderPaidDao lock row, generate QR if missing, and progress recurring schedule when transitioning 0 -> 1", async () => {
    const { executed, state } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("SELECT @new_inv_no")) return cb(null, [{ inv_no: "INV-952" }]);
      if (clean.includes("generate_invoice_number")) return cb(null, []);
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
      if (clean.includes("FROM ordersubcriptions WHERE orderId = ? LIMIT 1 FOR UPDATE")) {
        return cb(null, [
          {
            id: 21,
            orderId: 480,
            allSheduleDates: JSON.stringify(["2026-12-17", "2026-12-24"]),
            packPrice: 1590,
            allocatedAmount: 3180,
            usedallocated: 3180,
            ordCount: 2,
            remainOrdCount: 1,
            grpStatus: "Active",
          },
        ]);
      }
      if (clean.includes("DATE_FORMAT(sheduleDate, '%Y-%m-%d') = ?")) return cb(null, []);
      if (clean.includes("FROM orders WHERE id = ? LIMIT 1")) {
        return cb(null, [{ id: 480, userId: 88, ordType: "Subscription", isPackage: 1, delivaryMethod: "Delivery" }]);
      }
      if (clean.includes("FROM processorders WHERE orderId = ? ORDER BY id DESC")) {
        return cb(null, [{ id: 951, creditPaid: 0, moneyPaid: 1590, amount: 1590, isPaid: 1, paymentMethod: "Card", deliveryCharge: 0 }]);
      }
      if (clean.includes("FROM orderpackage op WHERE op.orderId = ?")) {
        return cb(null, [{ packageId: 12, qty: 1 }]);
      }
      if (clean.startsWith("INSERT INTO processorders")) return cb(null, { insertId: 952 });
      if (clean.startsWith("INSERT INTO orderpackage")) return cb(null, { insertId: 199 });
      if (clean.startsWith("UPDATE")) return cb(null, { affectedRows: 1 });
      return cb(null, []);
    });

    const reminderRes = await orderDao.payReminderOrderDao({ processOrderId: 951, userId: 88 });
    expect(reminderRes.success).toBe(true);
    expect(state.committed).toBe(true);
    expect(generateAndUploadQRCode).toHaveBeenCalledTimes(1);
    expect(generateAndUploadQRCode).toHaveBeenCalledWith("INV-951", { throwOnError: true });
    expect(executed.some((e) => e.sql.startsWith("INSERT INTO processorders"))).toBe(true);
    expect(executed.some((e) => e.sql.startsWith("UPDATE ordersubcriptions"))).toBe(true);
  });

  test("markOrderPaidDao uses transaction + FOR UPDATE, generates QR on 0 -> 1, and falls back to +7 days when allSheduleDates is missing", async () => {
    const { executed, state } = createFakeTxEnv((sql, _params, cb) => {
      const clean = sql.replace(/\s+/g, " ").trim();
      if (clean.includes("SELECT @new_inv_no")) return cb(null, [{ inv_no: "INV-962" }]);
      if (clean.includes("generate_invoice_number")) return cb(null, []);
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
      if (clean.includes("FROM ordersubcriptions WHERE orderId = ? LIMIT 1 FOR UPDATE")) {
        return cb(null, [
          {
            id: 22,
            orderId: 490,
            allSheduleDates: null,
            packPrice: null,
            ordCount: 4,
            remainOrdCount: 3,
            grpStatus: "Active",
          },
        ]);
      }
      if (clean.includes("DATE_FORMAT(sheduleDate, '%Y-%m-%d') = ?")) return cb(null, []);
      if (clean.includes("FROM orders WHERE id = ? LIMIT 1")) {
        return cb(null, [{ id: 490, userId: 89, ordType: "Regular", isPackage: 1, delivaryMethod: "Delivery" }]);
      }
      if (clean.includes("FROM processorders WHERE orderId = ? ORDER BY id DESC")) {
        return cb(null, [{ id: 961, paymentMethod: "Card", deliveryCharge: 200 }]);
      }
      if (clean.includes("FROM orderpackage op") && clean.includes("marketplacepackages mp")) {
        return cb(null, [{ packageId: 12, qty: 1, packageFee: 1690 }]);
      }
      if (clean.includes("FROM orderadditionalitems oai")) return cb(null, []);
      if (clean.startsWith("INSERT INTO processorders")) return cb(null, { insertId: 962 });
      if (clean.startsWith("INSERT INTO orderpackage")) return cb(null, { insertId: 200 });
      if (clean.startsWith("UPDATE")) return cb(null, { affectedRows: 1 });
      return cb(null, []);
    });

    const ok = await orderDao.markOrderPaidDao("INV-961", 1690);
    expect(ok).toBe(true);
    expect(state.committed).toBe(true);

    const nextInsert = executed.find((e) => e.sql.startsWith("INSERT INTO processorders"));
    const d = nextInsert.params[10];
    const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    // 2026-12-17 + 7 days = 2026-12-24
    expect(ymd).toBe("2026-12-24");
    // Regular recurring next order sets isPaid = 0, amount = 0, creditPaid = 0, moneyPaid = 0, qrCode = null
    expect(nextInsert.params[3]).toBe(0);
    expect(nextInsert.params[4]).toBe(0);
    expect(nextInsert.params[9]).toBeNull();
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
});
