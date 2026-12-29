const db = require("../startup/database");
const NodeCache = require("node-cache");

// Test accounts change almost never — refresh every 5 minutes.
const cache = new NodeCache({ stdTTL: 300, checkperiod: 120 });
const CACHE_KEY = "testAccounts";

const digitsOnly = (v) => String(v || "").replace(/[^0-9]/g, "");
const last9 = (v) => digitsOnly(v).slice(-9);
const normEmail = (v) => String(v || "").trim().toLowerCase();

/**
 * Loads every test account once per 5 minutes. There are only one or two,
 * so all matching happens in memory — roughly one query per 5 minutes total.
 */
const getTestAccounts = async () => {
  const cached = cache.get(CACHE_KEY);
  if (cached) return cached;
  try {
    const [rows] = await db.collectionofficer.promise().query(
      `SELECT id, email, phoneCode, phoneNumber
       FROM collection_officer.marketplaceusers
       WHERE isTestAccount = 1`
    );
    cache.set(CACHE_KEY, rows || []);
    return rows || [];
  } catch (err) {
    // Fail OPEN: never suppress a real customer's notification because of a DB blip.
    console.warn("⚠️ [TestAccount] Lookup failed, treating as non-test:", err.message);
    return [];
  }
};

const isTestUserId = async (userId) => {
  if (!userId) return false;
  const accounts = await getTestAccounts();
  return accounts.some((a) => String(a.id) === String(userId));
};

const isTestEmail = async (email) => {
  if (!email) return false;
  const target = normEmail(email);
  const accounts = await getTestAccounts();
  return accounts.some((a) => normEmail(a.email) === target);
};

const isTestPhone = async (phone) => {
  const target = last9(phone);
  if (target.length < 9) return false;
  const accounts = await getTestAccounts();
  return accounts.some((a) => last9(`${a.phoneCode || ""}${a.phoneNumber || ""}`) === target);
};

const getSinkEmail = () => process.env.REVIEW_SINK_EMAIL || null;

const clearTestAccountCache = () => cache.del(CACHE_KEY);

module.exports = {
  isTestUserId,
  isTestEmail,
  isTestPhone,
  getSinkEmail,
  clearTestAccountCache,
};