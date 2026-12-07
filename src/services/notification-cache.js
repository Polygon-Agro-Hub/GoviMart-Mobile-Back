const cache = require("../cache/cache");

const UNREAD_PREFIX = "govimart_unread_";
const UNREAD_TTL_SECONDS = 60;
const DISPATCHED_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DISPATCHED_IDS = 10000;

const dispatchedNotifIds = new Map();

/**
 * Get cached unread notification count for a user.
 */
function getUnreadCount(userId) {
  if (!userId) return null;
  const count = cache.get(`${UNREAD_PREFIX}${userId}`);
  return typeof count === "number" ? count : null;
}

/**
 * Set unread notification count in cache for a user with short TTL
 * so external DB inserts cannot leave counts permanently stale.
 */
function setUnreadCount(userId, count) {
  if (!userId) return;
  const safeCount = Math.max(0, parseInt(count, 10) || 0);
  cache.set(`${UNREAD_PREFIX}${userId}`, safeCount, UNREAD_TTL_SECONDS);
}

/**
 * Increment unread count by 1 in cache (when a new notification arrives).
 */
function incrementUnreadCount(userId) {
  if (!userId) return 1;
  const current = getUnreadCount(userId);
  const updated = current !== null ? current + 1 : 1;
  setUnreadCount(userId, updated);
  return updated;
}

/**
 * Decrement unread count by 1 in cache (when a notification is marked read).
 */
function decrementUnreadCount(userId) {
  if (!userId) return 0;
  const current = getUnreadCount(userId);
  if (current !== null) {
    const updated = Math.max(0, current - 1);
    setUnreadCount(userId, updated);
    return updated;
  }
  return 0;
}

/**
 * Invalidate cached unread count for a user.
 */
function invalidateUnreadCount(userId) {
  if (!userId) return;
  cache.del(`${UNREAD_PREFIX}${userId}`);
}

/**
 * Record a notification DB ID as already emitted via Socket.IO / Push
 * so scheduled DB sync retries do not duplicate it.
 */
function markNotificationDispatched(notificationId) {
  const id = Number(notificationId);
  if (!id) return;

  const now = Date.now();
  dispatchedNotifIds.set(id, now);

  if (dispatchedNotifIds.size > MAX_DISPATCHED_IDS) {
    const cutoff = now - DISPATCHED_TTL_MS;
    for (const [key, ts] of dispatchedNotifIds.entries()) {
      if (ts < cutoff || dispatchedNotifIds.size > MAX_DISPATCHED_IDS) {
        dispatchedNotifIds.delete(key);
      } else {
        break;
      }
    }
  }
}

/**
 * Check whether a notification DB ID was already dispatched recently.
 */
function isNotificationDispatched(notificationId) {
  const id = Number(notificationId);
  if (!id) return false;

  const ts = dispatchedNotifIds.get(id);
  if (!ts) return false;

  if (Date.now() - ts > DISPATCHED_TTL_MS) {
    dispatchedNotifIds.delete(id);
    return false;
  }
  return true;
}

module.exports = {
  getUnreadCount,
  setUnreadCount,
  incrementUnreadCount,
  decrementUnreadCount,
  invalidateUnreadCount,
  markNotificationDispatched,
  isNotificationDispatched,
};
