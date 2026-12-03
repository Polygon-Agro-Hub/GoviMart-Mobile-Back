const notificationDao = require("../dao/notification.dao");
const notificationCache = require("./notification-cache");
const { sendPushToUser } = require("./pushNotificationService");

const COLOMBO_TIMEZONE = "Asia/Colombo";
const DEFAULT_LOOKBACK_MINUTES = 15;
const USER_BATCH_SIZE = 20;
const TIMER_POLL_MS = 15000;

// Scheduled DB event times in Asia/Colombo (UTC+5:30):
// 08:00 AM -> +5m check at 08:05, +7m safety retry at 08:07
// 06:00 PM -> +5m check at 18:05, +7m safety retry at 18:07
// 07:00 PM -> +5m check at 19:05, +7m safety retry at 19:07
// 09:30 PM -> +5m check at 21:35, +7m safety retry at 21:37
const SCHEDULED_CHECK_SLOTS = [
  { time: "08:05", eventTime: "08:00", kind: "primary" },
  { time: "08:07", eventTime: "08:00", kind: "retry" },
  { time: "18:05", eventTime: "18:00", kind: "primary" },
  { time: "18:07", eventTime: "18:00", kind: "retry" },
  { time: "19:05", eventTime: "19:00", kind: "primary" },
  { time: "19:07", eventTime: "19:00", kind: "retry" },
  { time: "21:35", eventTime: "21:30", kind: "primary" },
  { time: "21:37", eventTime: "21:30", kind: "retry" },
  // TEMP TEST: 03:30 PM IST
  { time: "15:30", eventTime: "15:25", kind: "test" },
];

const slotLookup = new Map(SCHEDULED_CHECK_SLOTS.map((slot) => [slot.time, slot]));
const executedSlotKeys = new Set();

let watcherInterval = null;
let isSyncRunning = false;

const colomboFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: COLOMBO_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/**
 * Return current date (YYYY-MM-DD) and time (HH:MM) in Asia/Colombo.
 */
function getColomboDateTimeParts(date = new Date()) {
  const parts = {};
  for (const part of colomboFormatter.formatToParts(date)) {
    if (part.type !== "literal") {
      parts[part.type] = part.value;
    }
  }
  const hour = parts.hour === "24" ? "00" : parts.hour;
  return {
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
    timeKey: `${hour}:${parts.minute}`,
  };
}

/**
 * Deliver pending notifications for a single user (Socket.IO + FCM/Expo + unread cache sync).
 */
async function deliverUserNotifications(userId, userNotifications, socketApi) {
  const buyerType = userNotifications[0]?.buyerType || "Retail";

  let unreadCount = 0;
  try {
    unreadCount = await notificationDao.getUnreadCountDao(userId, buyerType);
    notificationCache.setUnreadCount(userId, unreadCount);
  } catch (countErr) {
    console.warn(`⚠️ [ScheduledNotif] Failed unread count query for user ${userId}:`, countErr.message);
  }

  let sentForUser = 0;

  for (const notif of userNotifications) {
    // Atomically claim in DB so parallel Vercel containers or retries never duplicate pushes
    const claimed = await notificationDao.claimUndispatchedNotificationDao(notif.id);
    notificationCache.markNotificationDispatched(notif.id);

    if (!claimed) {
      continue;
    }

    sentForUser += 1;
    const payload = {
      ...notif,
      unreadCount,
    };
    delete payload.buyerType;

    try {
      socketApi.emitNotificationToUser(userId, payload);
    } catch (sockErr) {
      console.warn(`⚠️ [ScheduledNotif] Socket emit error for user ${userId}:`, sockErr.message);
    }

    try {
      await sendPushToUser(userId, {
        title: payload.title,
        body: payload.message,
        data: {
          ...payload,
          orderId: payload.orderId || payload.processOrderId,
          invNo: payload.invNo,
        },
      });
    } catch (pushErr) {
      console.warn(`⚠️ [ScheduledNotif] Push error for user ${userId}:`, pushErr.message);
    }
  }

  if (sentForUser > 0) {
    try {
      socketApi.emitUnreadCountToUser(userId, unreadCount);
    } catch (_) { }
  }

  return sentForUser;
}

/**
 * Check for recent unread DB notifications not yet emitted and dispatch them in batches.
 */
async function syncScheduledNotifications({
  lookbackMinutes = DEFAULT_LOOKBACK_MINUTES,
  triggerSource = "manual",
  slot = null,
} = {}) {
  if (isSyncRunning) {
    console.log("ℹ️ [ScheduledNotif] Sync already in progress, skipping overlapping run.");
    return { skipped: true, totalChecked: 0, dispatchedCount: 0, affectedUsers: 0 };
  }

  isSyncRunning = true;
  const label = slot ? `${slot.time} (${slot.kind} for ${slot.eventTime} event)` : triggerSource;

  try {
    const recentRows = await notificationDao.getRecentUnreadNotificationsDao(lookbackMinutes);
    const pendingRows = recentRows.filter(
      (row) => row.userId && !notificationCache.isNotificationDispatched(row.id)
    );

    if (pendingRows.length === 0) {
      console.log(`ℹ️ [ScheduledNotif] [${label}] Checked ${recentRows.length} recent row(s) — 0 pending.`);
      return { totalChecked: recentRows.length, dispatchedCount: 0, affectedUsers: 0 };
    }

    // Group notifications by userId so unreadCount and socket badge update run once per user
    const byUser = new Map();
    for (const row of pendingRows) {
      const uid = Number(row.userId);
      if (!byUser.has(uid)) byUser.set(uid, []);
      byUser.get(uid).push(row);
    }

    // Lazy require avoids circular dependency with socket.js
    const socketApi = require("../socket/socket");
    const userEntries = Array.from(byUser.entries());

    let totalDispatched = 0;
    let affectedUsers = 0;

    for (let i = 0; i < userEntries.length; i += USER_BATCH_SIZE) {
      const batch = userEntries.slice(i, i + USER_BATCH_SIZE);
      const counts = await Promise.all(
        batch.map(([userId, items]) => deliverUserNotifications(userId, items, socketApi))
      );
      for (const sent of counts) {
        if (sent > 0) {
          totalDispatched += sent;
          affectedUsers += 1;
        }
      }
    }

    if (totalDispatched > 0) {
      notificationDao.pruneDispatchLogDao(7).catch(() => {});
    }

    console.log(
      `📢 [ScheduledNotif] [${label}] Dispatched ${totalDispatched} DB notification(s) to ${affectedUsers} user(s).`
    );

    return {
      totalChecked: recentRows.length,
      dispatchedCount: totalDispatched,
      affectedUsers,
    };
  } catch (err) {
    console.error(`❌ [ScheduledNotif] [${label}] Sync failed:`, err.message);
    return { totalChecked: 0, dispatchedCount: 0, affectedUsers: 0, error: err.message };
  } finally {
    isSyncRunning = false;
  }
}

/**
 * Start lightweight Colombo-time scheduler for +5m checks and +7m safety retries.
 * Executes zero DB queries outside the 8 target minutes each day.
 */
function startScheduledNotificationWatcher(checkIntervalMs = TIMER_POLL_MS) {
  if (watcherInterval) return;

  // Serverless environments do not keep background intervals alive; use external/Vercel cron via /sync-scheduled
  if (process.env.VERCEL) {
    console.log("ℹ️ [ScheduledNotif] Vercel runtime detected; use /api/notification/sync-scheduled cron.");
    return;
  }

  // Under PM2 cluster mode, only worker 0 runs the scheduled check to avoid duplicate pushes
  if (process.env.NODE_APP_INSTANCE && process.env.NODE_APP_INSTANCE !== "0") {
    return;
  }

  watcherInterval = setInterval(() => {
    const { dateKey, timeKey } = getColomboDateTimeParts();
    const slot = slotLookup.get(timeKey);
    if (!slot) return;

    const slotRunKey = `${dateKey}_${slot.time}`;
    if (executedSlotKeys.has(slotRunKey)) return;

    executedSlotKeys.add(slotRunKey);
    if (executedSlotKeys.size > 32) {
      for (const oldKey of executedSlotKeys) {
        if (!oldKey.startsWith(dateKey)) {
          executedSlotKeys.delete(oldKey);
        }
      }
    }

    syncScheduledNotifications({
      lookbackMinutes: DEFAULT_LOOKBACK_MINUTES,
      triggerSource: "timer",
      slot,
    });
  }, checkIntervalMs);

  if (watcherInterval.unref) {
    watcherInterval.unref();
  }

  console.log(
    "⏰ [ScheduledNotif] Watcher active (Asia/Colombo): " +
      SCHEDULED_CHECK_SLOTS.map((s) => s.time).join(", ")
  );
}

module.exports = {
  SCHEDULED_CHECK_SLOTS,
  getColomboDateTimeParts,
  syncScheduledNotifications,
  startScheduledNotificationWatcher,
};
