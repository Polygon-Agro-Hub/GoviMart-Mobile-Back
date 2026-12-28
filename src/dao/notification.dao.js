const db = require("../startup/database");
const { emitNotificationToUser, emitUnreadCountToUser } = require("../socket/socket");
const notificationCache = require("../services/notification-cache");

/**
 * Builds the "effective" return reason and fixes the message text.
 */
const formatNotificationMessage = (rawMessage, returnReason, returnNote) => {
  let msg = rawMessage || "";
  const effectiveReason =
    returnReason && returnReason.toLowerCase() === "other" && returnNote
      ? returnNote
      : returnNote ||
      (returnReason && returnReason.toLowerCase() !== "other" ? returnReason : "");

  if (effectiveReason) {
    msg = msg.replace(
      /Reason\s*:\s*[“"'\`\u201C\u201D\u2018\u2019]?Other[”"'\`\u201C\u201D\u2018\u2019]?/gi,
      `Reason : “${effectiveReason}”`
    );
  }

  // Move Reason section to a second line (newline)
  msg = msg.replace(/([^\n\r])\s*(?:[.]\s*)?(Reason\s*[:：])/gi, (match, prefix, reasonTag) => {
    const trimmedPrefix = prefix.trimEnd();
    const hasPunctuation = /[.!?]$/.test(trimmedPrefix);
    return trimmedPrefix + (hasPunctuation ? "" : ".") + "\n" + reasonTag;
  });

  return { message: msg, effectiveReason };
};

const buildRoleFilter = (buyerType) => {
  const isWholesale = buyerType && String(buyerType).toLowerCase() === "wholesale";
  return isWholesale
    ? "AND LOWER(n.Title) NOT LIKE '%package finalization review%' AND LOWER(n.Title) NOT LIKE '%package review%'"
    : "";
};

const formatNotificationRow = (row) => {
  const { message, effectiveReason } = formatNotificationMessage(
    row.message,
    row.returnReason,
    row.returnNote
  );
  return {
    ...row,
    // always send real numbers so the app can trust these flags
    isFinalized: Number(row.isFinalized) === 1 ? 1 : 0,
    isConfirmed: Number(row.isConfirmed) === 1 ? 1 : 0,
    returnReason: effectiveReason || row.returnReason,
    message,
  };
};

/**
 * Fetch all notifications for a given user.
 */
exports.getUserNotificationsDao = (userId, limit = 50, offset = 0, buyerType = "Retail") => {
  return new Promise((resolve, reject) => {
    const roleFilter = buildRoleFilter(buyerType);

    const sql = `
  SELECT 
    n.id,
    n.orderId AS processOrderId,
    n.Title AS title,
    n.message,
    n.isRead,
    n.createdAt,
    po.invNo,
    po.orderId AS orderId,
    po.orderId AS mainOrderId,
    po.amount,
    DATE_FORMAT(po.sheduleDate, '%Y-%m-%d') AS sheduleDate,
    po.status AS orderStatus,
    po.isFinalized,
    po.isConfirmed,
    o.delivaryMethod,
    EXISTS (
      SELECT 1 FROM ordersubcriptions os WHERE os.orderId = o.id
    ) AS isRecurring,
    rr.rsnEnglish AS returnReason,
    dro.note AS returnNote
  FROM ordernotfication n
  JOIN processorders po ON n.orderId = po.id
  JOIN orders o ON po.orderId = o.id
  LEFT JOIN driverorders do_item ON do_item.orderId = po.id
  LEFT JOIN driverreturnorders dro ON dro.drvOrderId = do_item.id
  LEFT JOIN returnreason rr ON rr.id = dro.returnReasonId
  WHERE o.userId = ?
    ${roleFilter}
  ORDER BY n.createdAt DESC, n.id DESC
  LIMIT ? OFFSET ?
`;

    db.collectionofficer.query(sql, [userId, Number(limit), Number(offset)], (err, results) => {
      if (err) {
        console.error("❌ Error fetching user notifications:", err);
        return reject(err);
      }

      resolve((results || []).map(formatNotificationRow));
    });
  });
};

/**
 * Count unread notifications for a user.
 */
exports.getUnreadCountDao = (userId, buyerType = "Retail") => {
  return new Promise((resolve, reject) => {
    const roleFilter = buildRoleFilter(buyerType);

    const sql = `
      SELECT COUNT(*) AS unreadCount
      FROM ordernotfication n
      JOIN processorders po ON n.orderId = po.id
      JOIN orders o ON po.orderId = o.id
      WHERE o.userId = ? AND n.isRead = 0
        ${roleFilter}
    `;

    db.collectionofficer.query(sql, [userId], (err, results) => {
      if (err) {
        console.error("❌ Error fetching unread count:", err);
        return reject(err);
      }
      resolve(results[0]?.unreadCount || 0);
    });
  });
};

/**
 * Mark a single notification as read.
 */
exports.markAsReadDao = (notificationId, userId) => {
  return new Promise((resolve, reject) => {
    const sql = `
      UPDATE ordernotfication n
      JOIN processorders po ON n.orderId = po.id
      JOIN orders o ON po.orderId = o.id
      SET n.isRead = 1
      WHERE n.id = ? AND o.userId = ?
    `;

    db.collectionofficer.query(sql, [notificationId, userId], async (err, result) => {
      if (err) {
        console.error("❌ Error marking notification as read:", err);
        return reject(err);
      }

      try {
        const unreadCount = await exports.getUnreadCountDao(userId);
        emitUnreadCountToUser(userId, unreadCount);
      } catch (_) { }

      resolve(result.affectedRows > 0);
    });
  });
};

/**
 * Mark all notifications as read for a user.
 */
exports.markAllAsReadDao = (userId) => {
  return new Promise((resolve, reject) => {
    const sql = `
      UPDATE ordernotfication n
      JOIN processorders po ON n.orderId = po.id
      JOIN orders o ON po.orderId = o.id
      SET n.isRead = 1
      WHERE o.userId = ? AND n.isRead = 0
    `;

    db.collectionofficer.query(sql, [userId], (err, result) => {
      if (err) {
        console.error("❌ Error marking all notifications as read:", err);
        return reject(err);
      }

      emitUnreadCountToUser(userId, 0);
      resolve(result.affectedRows);
    });
  });
};

/**
 * Create a new notification in DB and emit via Socket.IO.
 */
exports.createNotificationDao = (arg1, arg2, arg3) => {
  let orderId, title, message;
  if (typeof arg1 === "object" && arg1 !== null) {
    orderId = arg1.orderId;
    title = arg1.title;
    message = arg1.message;
  } else {
    orderId = arg1;
    title = arg2;
    message = arg3;
  }

  return new Promise((resolve, reject) => {
    const insertSql = `
      INSERT INTO ordernotfication (orderId, Title, message, isRead)
      VALUES (?, ?, ?, 0)
    `;

    db.collectionofficer.query(insertSql, [orderId, title, message], (err, result) => {
      if (err) {
        console.error("❌ Error creating notification:", err);
        return reject(err);
      }

      const newId = result.insertId;
      notificationCache.markNotificationDispatched(newId);
      exports.recordDispatchedNotificationDao(newId).catch(() => { });

      // Query complete notification with order details to emit via socket
      const fetchSql = `
        SELECT 
          n.id,
          n.orderId AS processOrderId,
          n.Title AS title,
          n.message,
          n.isRead,
          n.createdAt,
          po.invNo,
          po.orderId,
          po.amount,
          po.sheduleDate,
          po.status AS orderStatus,
          po.isFinalized,
          po.isConfirmed,
          o.userId,
          o.delivaryMethod,
          rr.rsnEnglish AS returnReason,
          dro.note AS returnNote
        FROM ordernotfication n
        JOIN processorders po ON n.orderId = po.id
        JOIN orders o ON po.orderId = o.id
        LEFT JOIN driverorders do_item ON do_item.orderId = po.id
        LEFT JOIN driverreturnorders dro ON dro.drvOrderId = do_item.id
        LEFT JOIN returnreason rr ON rr.id = dro.returnReasonId
        WHERE n.id = ?
      `;

      db.collectionofficer.query(fetchSql, [newId], async (err2, rows) => {
        if (err2 || !rows.length) {
          return resolve({ id: newId, orderId, title, message, isRead: 0 });
        }

        const notifData = formatNotificationRow(rows[0]);

        // Emit in real-time via Socket.IO
        if (notifData.userId) {
          try {
            const unreadCount = await exports.getUnreadCountDao(notifData.userId);
            notifData.unreadCount = unreadCount;

            // Sync with in-memory node-cache
            try {
              notificationCache.setUnreadCount(notifData.userId, unreadCount);
            } catch (_) { }

            emitNotificationToUser(notifData.userId, notifData);
            emitUnreadCountToUser(notifData.userId, unreadCount);
          } catch (_) {
            emitNotificationToUser(notifData.userId, notifData);
          }

          // Send remote Push Notification (Expo / FCM) and await completion so
          // Vercel Serverless does not freeze before the push HTTP call finishes
          try {
            const { sendPushToUser } = require("../services/pushNotificationService");
            await sendPushToUser(notifData.userId, {
              title: notifData.title,
              body: notifData.message,
              data: {
                ...notifData,
                orderId: notifData.orderId || notifData.processOrderId,
                invNo: notifData.invNo,
              },
            });
          } catch (err) {
            console.warn("⚠️ [NotificationDao] Failed to send push notification:", err?.message);
          }
        }

        resolve(notifData);
      });
    });
  });
};

/**
 * Seed all 14 dummy notification types for a specific user (e.g. user 383)
 */
exports.seedDummyNotificationsForUserDao = (userId) => {
  return new Promise(async (resolve, reject) => {
    try {
      // Find latest processorders for this user
      const findProcOrdersSql = `
        SELECT po.id AS proOrderId, po.invNo, po.sheduleDate, po.amount
        FROM processorders po
        JOIN orders o ON po.orderId = o.id
        WHERE o.userId = ?
        ORDER BY po.id DESC
        LIMIT 10
      `;

      db.collectionofficer.query(findProcOrdersSql, [userId], (err, rows) => {
        if (err) return reject(err);

        let defaultProOrderId = 3805;
        let defaultInvNo = "2609030012";

        if (rows && rows.length > 0) {
          defaultProOrderId = rows[0].proOrderId;
          defaultInvNo = rows[0].invNo || "2609030012";
        }

        const dummyTemplates = [
          {
            title: "Package Finalization Review",
            message: `Please review and finalize your package in #${defaultInvNo} to proceed the order.`,
            minutesAgo: 15,
            isRead: 0,
          },
          {
            title: "Order is Processing",
            message: `Your order #${defaultInvNo}, scheduled for August 8, is now being processed. We’ll keep you informed with further updates.`,
            minutesAgo: 60,
            isRead: 0,
          },
          {
            title: "Order is Out for Delivery",
            message: `Your order #${defaultInvNo}, scheduled for August 8, is now out for delivery. One of our drivers will be assigned to deliver your order shortly.`,
            minutesAgo: 180,
            isRead: 0,
          },
          {
            title: "Payment Reminder !!!",
            message: `Order #${defaultInvNo} – Rs. 1,000.00, scheduled for September 3. Please pay via online banking before September 1 at 6:00 PM to avoid cancellation.`,
            minutesAgo: 360,
            isRead: 0,
          },
          {
            title: "Order is Ready to Pickup",
            message: `Your order #${defaultInvNo}, scheduled for August 8, is now ready to pickup. Please visit our centre before 9:00 PM today to collect your order.`,
            minutesAgo: 720,
            isRead: 1,
          },
          {
            title: "Order Picked up",
            message: `Your order #${defaultInvNo}, has been successfully picked up. We hope you had a great experience with our service.`,
            minutesAgo: 1440, // 1 day ago
            isRead: 1,
          },
          {
            title: "Order Collected by Driver",
            message: `Your order #${defaultInvNo}, has been collected by our driver.`,
            minutesAgo: 1600,
            isRead: 1,
          },
          {
            title: "Order is On the Way",
            message: `Your order #${defaultInvNo}, is on its way to you. Our driver will deliver your order shortly.`,
            minutesAgo: 1800,
            isRead: 0,
          },
          {
            title: "Order Delivered",
            message: `Your order #${defaultInvNo}, has been successfully delivered. We hope you’re happy with our service and had a great experience. Thank you for choosing us!`,
            minutesAgo: 2880, // 2 days ago
            isRead: 1,
          },
          {
            title: "Order On Hold",
            message: `Your order #${defaultInvNo}, is currently on hold. Reason : “Customer didn’t answered the call.”`,
            minutesAgo: 4320, // 3 days ago
            isRead: 0,
          },
          {
            title: "Order is On the Way Again",
            message: `Your order #${defaultInvNo}, is back on the way to you. Our driver will deliver your order shortly.`,
            minutesAgo: 5000,
            isRead: 1,
          },
          {
            title: "Order Returned",
            message: `Your order #${defaultInvNo}, has been returned. Reason : “The customer didn’t answered the call.”`,
            minutesAgo: 6000,
            isRead: 1,
          },
          {
            title: "Order Cancelled",
            message: `Your order #${defaultInvNo}, has been cancelled.`,
            minutesAgo: 7200,
            isRead: 1,
          },
          {
            title: "Order Cancelled",
            message: `Your order #${defaultInvNo}, has been cancelled. Reason : “The customer did not respond to the package review confirmation within the required time.” If you have already made a payment for this order, the total amount will be added to your Polygon Wallet. You can use this credit toward your next order.`,
            minutesAgo: 8640,
            isRead: 1,
          },
        ];

        // Insert each dummy template with timestamp
        const insertPromises = dummyTemplates.map((item) => {
          return new Promise((res, rej) => {
            const createdAt = new Date(Date.now() - item.minutesAgo * 60 * 1000);
            const sql = `
              INSERT INTO ordernotfication (orderId, Title, message, isRead, createdAt)
              VALUES (?, ?, ?, ?, ?)
            `;
            db.collectionofficer.query(
              sql,
              [defaultProOrderId, item.title, item.message, item.isRead, createdAt],
              (insErr, r) => {
                if (insErr) return rej(insErr);
                res(r.insertId);
              }
            );
          });
        });

        Promise.all(insertPromises)
          .then((ids) => resolve({ count: ids.length, ids }))
          .catch(reject);
      });
    } catch (e) {
      reject(e);
    }
  });
};

/**
 * Resolve customer userId and processOrderId from orderId (handles both processorders.id and orders.id).
 * Now also returns isFinalized, isConfirmed and orderStatus.
 */
exports.resolveOrderCustomerDetailsDao = (orderId) => {
  return new Promise((resolve) => {
    // 1. Check if orderId matches processorders.id
    const sql1 = `
      SELECT po.id AS processOrderId, po.invNo, po.isFinalized, po.isConfirmed,
             po.status AS orderStatus, o.id AS orderId, o.userId
      FROM processorders po
      JOIN orders o ON po.orderId = o.id
      WHERE po.id = ?
      LIMIT 1
    `;
    db.collectionofficer.query(sql1, [orderId], (err1, rows1) => {
      if (!err1 && rows1 && rows1.length > 0) {
        return resolve(rows1[0]);
      }

      // 2. Check if orderId matches orders.id
      const sql2 = `
        SELECT po.id AS processOrderId, po.invNo, po.isFinalized, po.isConfirmed,
               po.status AS orderStatus, o.id AS orderId, o.userId
        FROM orders o
        JOIN processorders po ON po.orderId = o.id
        WHERE o.id = ?
        ORDER BY po.id DESC
        LIMIT 1
      `;
      db.collectionofficer.query(sql2, [orderId], (err2, rows2) => {
        if (!err2 && rows2 && rows2.length > 0) {
          return resolve(rows2[0]);
        }
        resolve(null);
      });
    });
  });
};

/**
 * Get latest process order and invoice number for a given user.
 * Now also returns isFinalized, isConfirmed and orderStatus.
 */
exports.getLatestProcessOrderForUserDao = (userId) => {
  return new Promise((resolve) => {
    const sql = `
      SELECT po.id AS processOrderId, po.invNo, po.isFinalized, po.isConfirmed,
             po.status AS orderStatus, o.id AS orderId, o.userId
      FROM processorders po
      JOIN orders o ON po.orderId = o.id
      WHERE o.userId = ?
      ORDER BY po.id DESC
      LIMIT 1
    `;
    db.collectionofficer.query(sql, [userId], (err, rows) => {
      if (err) return resolve(null);
      if (rows && rows.length > 0) {
        return resolve(rows[0]);
      }
      resolve(null);
    });
  });
};

let dispatchLogReadyPromise = null;

/**
 * Ensure lightweight dispatch tracking table exists so multi-container serverless
 * runs (e.g. Vercel) share deduplication state across +5m / +7m syncs.
 */
const ensureDispatchLogTable = () => {
  if (!dispatchLogReadyPromise) {
    const createSql = `
      CREATE TABLE IF NOT EXISTS ordernotification_dispatch_log (
        notificationId INT NOT NULL PRIMARY KEY,
        dispatchedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_dispatchedAt (dispatchedAt)
      )
    `;
    dispatchLogReadyPromise = new Promise((resolve, reject) => {
      db.collectionofficer.query(createSql, (err) => {
        if (err) {
          dispatchLogReadyPromise = null;
          return reject(err);
        }
        resolve(true);
      });
    });
  }
  return dispatchLogReadyPromise;
};

/**
 * Atomically claim an undispatched notification ID in DB.
 * Returns true only if this instance inserted the claim (affectedRows === 1).
 */
exports.claimUndispatchedNotificationDao = async (notificationId) => {
  const id = Number(notificationId);
  if (!id) return false;

  try {
    await ensureDispatchLogTable();
    return await new Promise((resolve) => {
      db.collectionofficer.query(
        "INSERT IGNORE INTO ordernotification_dispatch_log (notificationId) VALUES (?)",
        [id],
        (err, result) => {
          if (err) {
            console.warn("⚠️ [NotificationDao] Dispatch claim warning:", err.message);
            return resolve(true);
          }
          resolve((result?.affectedRows || 0) > 0);
        }
      );
    });
  } catch (err) {
    console.warn("⚠️ [NotificationDao] Failed ensuring dispatch log table:", err.message);
    return true;
  }
};

/**
 * Best-effort DB record for notifications already dispatched immediately by API code.
 */
exports.recordDispatchedNotificationDao = async (notificationId) => {
  const id = Number(notificationId);
  if (!id) return;
  try {
    await ensureDispatchLogTable();
    db.collectionofficer.query(
      "INSERT IGNORE INTO ordernotification_dispatch_log (notificationId) VALUES (?)",
      [id],
      () => { }
    );
  } catch (_) { }
};

/**
 * Remove dispatch log entries older than retentionDays to keep table tiny.
 */
exports.pruneDispatchLogDao = async (retentionDays = 7) => {
  const days = Math.max(1, parseInt(retentionDays, 10) || 7);
  try {
    await ensureDispatchLogTable();
    return await new Promise((resolve) => {
      db.collectionofficer.query(
        "DELETE FROM ordernotification_dispatch_log WHERE dispatchedAt < DATE_SUB(NOW(), INTERVAL ? DAY)",
        [days],
        (err, result) => {
          if (err) return resolve(0);
          resolve(result?.affectedRows || 0);
        }
      );
    });
  } catch (_) {
    return 0;
  }
};

/**
 * Fetch recent unread notifications created within the given lookback window (in minutes).
 * Used by the scheduled DB-event watcher to deliver notifications inserted directly by SQL events.
 */
exports.getRecentUnreadNotificationsDao = async (lookbackMinutes = 15) => {
  const safeMinutes = Math.max(1, parseInt(lookbackMinutes, 10) || 15);
  let joinDispatchLog = true;
  try {
    await ensureDispatchLogTable();
  } catch (err) {
    joinDispatchLog = false;
    console.warn("⚠️ [NotificationDao] Proceeding without dispatch log join:", err.message);
  }

  return new Promise((resolve, reject) => {
    const dispatchJoin = joinDispatchLog
      ? "LEFT JOIN ordernotification_dispatch_log dl ON dl.notificationId = n.id"
      : "";
    const dispatchWhere = joinDispatchLog ? "AND dl.notificationId IS NULL" : "";

    const sql = `
      SELECT
        n.id,
        n.orderId AS processOrderId,
        n.Title AS title,
        n.message,
        n.isRead,
        n.createdAt,
        po.invNo,
        po.orderId,
        po.amount,
        po.sheduleDate,
        po.status AS orderStatus,
        po.isFinalized,
        po.isConfirmed,
        o.userId,
        o.delivaryMethod,
        COALESCE(mu.buyerType, 'Retail') AS buyerType,
        rr.rsnEnglish AS returnReason,
        dro.note AS returnNote
      FROM ordernotfication n
      JOIN processorders po ON n.orderId = po.id
      JOIN orders o ON po.orderId = o.id
      LEFT JOIN marketplaceusers mu ON o.userId = mu.id
      LEFT JOIN driverorders do_item ON do_item.orderId = po.id
      LEFT JOIN driverreturnorders dro ON dro.drvOrderId = do_item.id
      LEFT JOIN returnreason rr ON rr.id = dro.returnReasonId
      ${dispatchJoin}
      WHERE n.isRead = 0
        AND n.createdAt >= DATE_SUB(NOW(), INTERVAL ? MINUTE)
        ${dispatchWhere}
        AND (
          LOWER(COALESCE(mu.buyerType, 'Retail')) != 'wholesale'
          OR (
            LOWER(n.Title) NOT LIKE '%package finalization review%'
            AND LOWER(n.Title) NOT LIKE '%package review%'
          )
        )
      ORDER BY n.id ASC
    `;

    db.collectionofficer.query(sql, [safeMinutes], (err, results) => {
      if (err) {
        console.error("❌ Error fetching recent unread notifications:", err);
        return reject(err);
      }

      resolve((results || []).map(formatNotificationRow));
    });
  });
};