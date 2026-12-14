const { collectionofficer } = require("../startup/database");
const { getApps, initializeApp, cert } = require("firebase-admin/app");
const { getMessaging } = require("firebase-admin/messaging");
const firebaseConfig = require("../constants/firebase-config");

let firebaseApp = null;
let messaging = null;
let firebaseInitialized = false;

function initFirebase() {
  if (firebaseInitialized) return messaging;

  try {
    if (!firebaseConfig || !firebaseConfig.project_id) {
      console.warn("⚠️ [PushService] Firebase configuration not found in constants/firebase-config");
      return null;
    }

    if (getApps().length === 0) {
      firebaseApp = initializeApp({
        credential: cert(firebaseConfig),
      });
      console.log("🔥 [PushService] Firebase Admin SDK initialized successfully with project:", firebaseConfig.project_id);
    } else {
      firebaseApp = getApps()[0];
    }

    messaging = getMessaging(firebaseApp);
    firebaseInitialized = true;
    return messaging;
  } catch (err) {
    console.error("❌ [PushService] Failed to initialize Firebase Admin SDK:", err.message);
    return null;
  }
}

/**
 * Save or update user push token in notificationpushtoken table
 * Using marketplaceUserId column linked via FK to marketplaceusers(id)
 */
async function saveUserPushToken(userId, pushToken, arg3 = "android", arg4) {
  if (!userId || !pushToken) {
    throw new Error("userId and pushToken are required");
  }

  // Support both (userId, pushToken, deviceType) and legacy (userId, pushToken, tokenType, deviceType)
  let deviceType = "android";
  if (typeof arg4 === "string") {
    deviceType = arg4;
  } else if (typeof arg3 === "string" && (arg3 === "android" || arg3 === "ios")) {
    deviceType = arg3;
  }

  const sql = `
    INSERT INTO notificationpushtoken (marketplaceUserId, pushToken, deviceType, updatedAt)
    VALUES (?, ?, ?, NOW())
    ON DUPLICATE KEY UPDATE
      deviceType = VALUES(deviceType),
      updatedAt = NOW()
  `;

  return new Promise((resolve, reject) => {
    collectionofficer.query(sql, [userId, pushToken, deviceType], (err, result) => {
      if (err) {
        console.error("❌ [PushService] Error saving push token:", err);
        return reject(err);
      }
      console.log(`✅ [PushService] Push token saved for marketplaceUserId: ${userId} (${deviceType})`);

      // Clean up older stale tokens for this user on this deviceType to prevent duplicate notifications
      const cleanupSql = `
        DELETE FROM notificationpushtoken 
        WHERE marketplaceUserId = ? AND deviceType = ? AND pushToken != ?
      `;
      collectionofficer.query(cleanupSql, [userId, deviceType, pushToken], (cleanErr) => {
        if (cleanErr) console.warn("⚠️ [PushService] Warning cleaning older tokens:", cleanErr.message);
      });

      resolve(result);
    });
  });
}

/**
 * Remove an invalid/expired token from the database
 */
function removeToken(pushToken) {
  const sql = "DELETE FROM notificationpushtoken WHERE pushToken = ?";
  collectionofficer.query(sql, [pushToken], (err) => {
    if (err) console.error("❌ Error removing expired push token:", err);
    else console.log("Removed expired/unregistered push token:", pushToken);
  });
}

/**
 * Send push notification to all active devices of a user
 */
async function sendPushToUser(userId, { title, body, data = {} }) {
  if (!userId) return;

  const getTokensSql = `
    SELECT pushToken, deviceType, updatedAt 
    FROM notificationpushtoken 
    WHERE marketplaceUserId = ?
    ORDER BY updatedAt DESC, id DESC
  `;

  return new Promise((resolve) => {
    collectionofficer.query(getTokensSql, [userId], async (err, rows) => {
      if (err) {
        console.error("❌ [PushService] Error fetching push tokens for user:", err);
        return resolve({ success: false, error: err.message });
      }

      if (!rows || rows.length === 0) {
        console.log(`ℹ️ [PushService] No registered push tokens found for userId: ${userId}`);
        return resolve({ success: true, count: 0 });
      }

      const fbMessaging = initFirebase();
      const stringifiedData = {};
      for (const [key, value] of Object.entries(data)) {
        stringifiedData[key] = typeof value === "string" ? value : JSON.stringify(value);
      }

      // De-duplicate tokens:
      // 1. If native FCM token exists and Firebase messaging is initialized, skip Expo tokens to prevent duplicate alerts to the same phone.
      // 2. Per deviceType, send only to the single latest active token.
      const hasNativeFcm = rows.some(
        (r) => !r.pushToken.startsWith("ExponentPushToken") && !r.pushToken.startsWith("ExpoPushToken")
      );

      const targetTokens = [];
      const seenPlatforms = new Set();

      for (const row of rows) {
        const { pushToken, deviceType } = row;
        const isExpo = pushToken.startsWith("ExponentPushToken") || pushToken.startsWith("ExpoPushToken");

        if (isExpo && hasNativeFcm && fbMessaging) {
          console.log(`ℹ️ [PushService] Skipping duplicate Expo token for user ${userId} since native FCM token is active`);
          continue;
        }

        const platformKey = `${deviceType}_${isExpo ? "expo" : "native"}`;
        if (seenPlatforms.has(platformKey)) {
          console.log(`ℹ️ [PushService] Skipping older token on platform ${platformKey} for user ${userId}`);
          continue;
        }
        seenPlatforms.add(platformKey);
        targetTokens.push(row);
      }

      console.log(`📢 [PushService] Filtered down to ${targetTokens.length} active unique token(s) for userId: ${userId}. Sending push...`);

      const results = [];

      for (const row of targetTokens) {
        const { pushToken, deviceType } = row;
        const isExpo = pushToken.startsWith("ExponentPushToken") || pushToken.startsWith("ExpoPushToken");

        // 1. Expo Push Token handling (auto-detected)
        if (isExpo) {
          try {
            const expoResponse = await fetch("https://exp.host/--/api/v2/push/send", {
              method: "POST",
              headers: {
                Accept: "application/json",
                "Accept-Encoding": "gzip, deflate",
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                to: pushToken,
                title: title,
                body: body,
                sound: "default",
                priority: "high",
                channelId: "default",
                _displayInForeground: true,
                data: stringifiedData,
              }),
            });
            const expoResult = await expoResponse.json();
            if (expoResult?.data?.status === "error") {
              console.warn(
                `⚠️ [PushService] Expo Push warning for token ${pushToken.slice(0, 15)}...:`,
                expoResult?.data?.message || expoResult?.data?.details?.error
              );
              if (
                expoResult?.data?.details?.error === "DeviceNotRegistered" ||
                expoResult?.data?.details?.error === "InvalidCredentials"
              ) {
                removeToken(pushToken);
              }
              results.push({ token: pushToken, success: false, error: expoResult?.data?.message });
            } else {
              console.log(`📱 [PushService] Expo Push response for token ${pushToken.slice(0, 15)}...:`, expoResult);
              results.push({ token: pushToken, success: true, type: "expo" });
            }
          } catch (expoErr) {
            console.error("❌ [PushService] Expo push error:", expoErr.message);
            results.push({ token: pushToken, success: false, error: expoErr.message });
          }
          continue;
        }

        // 2. Native FCM Token handling via Firebase Admin
        if (deviceType === "ios" && /^[a-f0-9]{64}$/i.test(pushToken)) {
          console.warn(`⚠️ [PushService] Skipping raw APNs hex token for user ${userId} (requires Expo Push Token on iOS).`);
          results.push({ token: pushToken, success: false, error: "Raw APNs token unsupported by FCM" });
          continue;
        }

        if (fbMessaging) {
          try {
            const message = {
              token: pushToken,
              notification: {
                title: title,
                body: body,
              },
              data: stringifiedData,
              android: {
                priority: "high",
                notification: {
                  channelId: "default",
                  sound: "default",
                  icon: "notification_icon",
                  color: "#FF8A00",
                  priority: "max",
                  defaultVibrateTimings: true,
                  visibility: "public",
                },
              },
              apns: {
                payload: {
                  aps: {
                    sound: "default",
                    badge: 1,
                  },
                },
              },
            };

            const response = await fbMessaging.send(message);
            console.log(`🔥 [PushService] FCM message sent successfully! MessageId: ${response}`);
            results.push({ token: pushToken, success: true, messageId: response });
          } catch (fcmErr) {
            console.error("❌ [PushService] FCM send error:", fcmErr.message);
            if (
              fcmErr.code === "messaging/registration-token-not-registered" ||
              fcmErr.code === "messaging/invalid-registration-token" ||
              fcmErr.code === "messaging/mismatched-credential" ||
              fcmErr.message?.includes("SenderId mismatch") ||
              fcmErr.message?.includes("not a valid FCM registration token")
            ) {
              removeToken(pushToken);
            }
            results.push({ token: pushToken, success: false, error: fcmErr.message });
          }
        } else {
          console.warn("⚠️ [PushService] Firebase Messaging not initialized; skipped FCM send for token:", pushToken.slice(0, 15));
        }
      }

      resolve({ success: true, count: results.length, results });
    });
  });
}

module.exports = {
  initFirebase,
  saveUserPushToken,
  sendPushToUser,
};
