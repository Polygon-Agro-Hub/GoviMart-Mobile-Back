const customerDao = require("../dao/customer.dao");
const authDao = require("../dao/auth.dao");
const userAuthEp = require("./auth.ep");
const jwt = require("jsonwebtoken");
const { randomUUID: uuidv4 } = require("crypto");
const asyncHandler = require("express-async-handler");
const uploadFileToS3 = require("../middlewares/s3upload");
const crypto = require("crypto");
const {
  addAddressSchema,
  updateAddressSchema,
} = require("../validations/customer.validations");

// Brute force lockout for phone change OTP (Risk 4.B)
const phoneOtpAttempts = new Map();

exports.getCustomerProfile = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const results = await customerDao.getCustomerProfileDao(userId);
    if (results.length === 0) {
      return res.status(404).json({ status: false, message: "User not found" });
    }
    return res.status(200).json({ status: true, data: results[0] });
  } catch (error) {
    console.error("❌ Profile fetch error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

exports.getSuggestions = asyncHandler(async (req, res) => {
  try {
    const results = await customerDao.getSuggestionsDao();
    return res.status(200).json({
      status: true,
      message: "Suggested items fetched successfully",
      items: results,
    });
  } catch (error) {
    console.error("❌ Suggestions fetch error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

exports.getIncludeItems = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const results = await customerDao.getIncludeItemsDao(userId);
    return res.status(200).json({
      status: true,
      items: results,
    });
  } catch (error) {
    console.error("❌ Include items fetch error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

exports.addIncludeItems = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const { items } = req.body;
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res
        .status(200)
        .json({ status: true, message: "No items to insert" });
    }
    await customerDao.addIncludeItemsDao(userId, items);
    return res
      .status(200)
      .json({ status: true, message: "Included items saved successfully" });
  } catch (error) {
    console.error("❌ Include items save error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

exports.deleteIncluded = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const { items } = req.body;
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res
        .status(200)
        .json({ status: true, message: "No items to delete" });
    }
    await customerDao.deleteIncludeItemsDao(userId, items);
    return res
      .status(200)
      .json({ status: true, message: "Included items deleted successfully" });
  } catch (error) {
    console.error("❌ Include items delete error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

exports.getExcludeItems = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const results = await customerDao.getExcludeItemsDao(userId);
    return res.status(200).json({
      status: true,
      items: results,
    });
  } catch (error) {
    console.error("❌ Exclude items fetch error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

exports.addExcludeItems = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const { items } = req.body;
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res
        .status(200)
        .json({ status: true, message: "No items to insert" });
    }
    await customerDao.addExcludeItemsDao(userId, items);
    return res
      .status(200)
      .json({ status: true, message: "Excluded items saved successfully" });
  } catch (error) {
    console.error("❌ Exclude items save error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

exports.deleteExcluded = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const { items } = req.body;
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res
        .status(200)
        .json({ status: true, message: "No items to delete" });
    }
    await customerDao.deleteExcludeItemsDao(userId, items);
    return res
      .status(200)
      .json({ status: true, message: "Excluded items deleted successfully" });
  } catch (error) {
    console.error("❌ Exclude items delete error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

exports.updateUserStatus = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const result = await customerDao.updateUserStatusDao(userId);
    return res.status(200).json({
      status: true,
      message: "User status updated successfully",
      result,
    });
  } catch (error) {
    console.error("❌ Update status error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

exports.getSavedAddresses = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.userId;

    if (!userId) {
      return res.status(401).json({
        status: false,
        message: "User not authenticated",
      });
    }

    const addresses =
      await customerDao.getSavedAddressesByCustomerIdDao(userId);

    if (!addresses || addresses.length === 0) {
      return res.status(200).json({
        status: false,
        message: "No saved addresses found",
        hasAddress: false,
      });
    }

    return res.status(200).json({
      status: true,
      message: "Saved addresses retrieved successfully",
      hasAddress: true,
      result: addresses,
    });
  } catch (error) {
    console.error("❌ Error fetching saved addresses:", error);
    return res.status(500).json({
      status: false,
      message: "Internal server error",
      hasAddress: false,
      error: error.message,
    });
  }
});

exports.getAccountDetails = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const results = await customerDao.getAccountDetailsDao(userId);
    if (results.length === 0) {
      return res.status(404).json({ status: false, message: "User not found" });
    }
    return res.status(200).json({ status: true, data: results[0] });
  } catch (error) {
    console.error("❌ Account details fetch error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

exports.getSubscriptionAllocations = asyncHandler(async (req, res) => {
  try {
    const rows = await customerDao.getSubscriptionAllocationsDao(req.user.id);

    const data = rows.map((row) => ({
      id: String(row.id),
      name: row.packageName || `Subscription Order #${row.orderId}`,
      remainingAmount: Number(row.usedAllocated || 0),
      endsOn: row.endsOn,
      pausedUntil: row.pausedUntil || undefined,
    }));

    return res.status(200).json({ status: true, data });
  } catch (error) {
    console.error("❌ Subscription allocation fetch error:", error);
    return res
      .status(500)
      .json({ status: false, message: "Failed to load subscriptions" });
  }
});

// ---------- Add User Address ----------
exports.addAddress = asyncHandler(async (req, res) => {
  try {
    const customerId = req.user.id;

    const { error, value } = addAddressSchema.validate(req.body, {
      abortEarly: true,
      stripUnknown: true,
    });
    if (error) {
      return res.status(400).json({
        status: false,
        message: error.details[0].message,
      });
    }

    const result = await customerDao.addAddressDao(customerId, value);
    return res
      .status(201)
      .json({ status: true, message: "Address added successfully", result });
  } catch (error) {
    if (error.code === "DUPLICATE_SAVE_AS") {
      return res.status(409).json({
        status: false,
        message: "An address with this name already exists. Please use a different name.",
      });
    }
    console.error("❌ Add address error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

// ---------- Update User Address ----------
exports.updateAddress = asyncHandler(async (req, res) => {
  try {
    const customerId = req.user.id;
    const { addressId } = req.params;

    const { error, value } = updateAddressSchema.validate(req.body, {
      abortEarly: true,
      stripUnknown: true,
    });
    if (error) {
      return res.status(400).json({
        status: false,
        message: error.details[0].message,
      });
    }

    const result = await customerDao.updateAddressDao(
      addressId,
      customerId,
      value,
    );

    if (result.affectedRows === 0) {
      return res
        .status(404)
        .json({ status: false, message: "Address not found" });
    }

    return res
      .status(200)
      .json({ status: true, message: "Address updated successfully" });
  } catch (error) {
    if (error.code === "DUPLICATE_SAVE_AS") {
      return res.status(409).json({
        status: false,
        message: "An address with this name already exists. Please use a different name.",
      });
    }
    console.error("❌ Update address error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

// ---------- Delete User Address ----------
exports.deleteAddress = asyncHandler(async (req, res) => {
  try {
    const customerId = req.user.id;
    const { addressId } = req.params;
    const { buildingType } = req.query;

    if (!buildingType || !["Apartment", "House"].includes(buildingType)) {
      return res
        .status(400)
        .json({ status: false, message: "Valid buildingType is required" });
    }

    const result = await customerDao.deleteAddressDao(
      addressId,
      customerId,
      buildingType,
    );

    if (result.affectedRows === 0) {
      return res
        .status(404)
        .json({ status: false, message: "Address not found" });
    }

    return res
      .status(200)
      .json({ status: true, message: "Address deleted successfully" });
  } catch (error) {
    console.error("❌ Delete address error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

// ---------- Update User Details ----------
exports.updateUserDetails = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;

    if (req.body.nic) {
      const isNicTaken = await customerDao.isNicTakenDao(userId, req.body.nic);
      if (isNicTaken) {
        return res.status(400).json({ status: false, message: "NIC or Passport number already exists" });
      }
    }

    if (req.body.email) {
      const cleanEmail = String(req.body.email).trim();
      const emailRegex =
        /^[a-zA-Z0-9]+([._%+-][a-zA-Z0-9]+)*@([a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]\.)*[a-zA-Z0-9][a-zA-Z0-9-]{1,}[a-zA-Z0-9]\.[a-zA-Z]{2,}(?:\.[a-zA-Z]{2,})?$/;
      if (
        cleanEmail.includes(" ") ||
        cleanEmail.includes("..") ||
        cleanEmail.startsWith(".") ||
        cleanEmail.endsWith(".") ||
        !emailRegex.test(cleanEmail)
      ) {
        return res.status(400).json({ status: false, message: "Invalid email address" });
      }

      const isEmailTaken = await customerDao.isEmailTakenDao(userId, cleanEmail);
      if (isEmailTaken) {
        return res.status(400).json({ status: false, message: "Email already exists" });
      }
    }

    if (req.body.image !== undefined) {
      const existingUser = await customerDao.getCustomerProfileDao(userId);
      const oldImage = existingUser?.[0]?.image;
      const newImage =
        req.body.image && typeof req.body.image === "string" ? req.body.image.trim() : null;
      if (oldImage && oldImage !== newImage) {
        try {
          const deleteFromR2 = require("../middlewares/s3delete");
          await deleteFromR2(oldImage);
        } catch (delErr) {
          console.warn(" ⚠️ Failed to delete old profile image from R2:", delErr.message);
        }
      }
    }

    const result = await customerDao.updateUserDetailsDao(userId, req.body);

    if (result.affectedRows === 0) {
      // In MySQL, affectedRows is 0 when matching rows already have identical values
      const existingUser = await customerDao.getCustomerProfileDao(userId);
      if (existingUser && existingUser.length > 0) {
        return res.status(200).json({
          status: true,
          message: "No changes were made to your account details.",
        });
      }
      return res.status(404).json({ status: false, message: "User not found" });
    }

    return res
      .status(200)
      .json({ status: true, message: "User details updated successfully" });
  } catch (error) {
    console.error("❌ Update user details error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

// ---------- Get Delete Account Status ----------
exports.getDeleteAccountStatus = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const statusData = await customerDao.getDeleteAccountStatusDao(userId);
    return res.status(200).json({ status: true, data: statusData });
  } catch (error) {
    console.error("❌ Get delete account status error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

// ---------- Delete User Account ----------
exports.deleteUserAccount = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const statusData = await customerDao.getDeleteAccountStatusDao(userId);

    if (statusData.hasNegativeCredit) {
      return res.status(400).json({
        status: false,
        message: "You have a negative Polygon Wallet on your account. Please clear the outstanding balance before deleting your account.",
      });
    }

    if (statusData.hasProcessingOrders) {
      return res.status(400).json({
        status: false,
        message: "You have processing orders. Once all of them are completed, you may delete your account.",
      });
    }

    const result = await customerDao.deleteUserAccountDao(userId);

    if (result.affectedRows === 0) {
      return res.status(404).json({ status: false, message: "User not found" });
    }

    return res
      .status(200)
      .json({ status: true, message: "Account deleted successfully" });
  } catch (error) {
    console.error("❌ Delete account error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

// ---------- Send OTP to verify a new phone number ----------
exports.sendPhoneChangeOtp = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const { phoneCode, phoneNumber } = req.body;

    if (!phoneCode || !phoneNumber) {
      return res
        .status(400)
        .json({ status: false, message: "phoneCode and phoneNumber are required." });
    }

    const normalizedPhone = String(phoneNumber).replace(/[^0-9]/g, "");
    if (normalizedPhone.length < 8 || normalizedPhone.length > 10) {
      return res
        .status(400)
        .json({ status: false, message: "Invalid phone number." });
    }

    // Reject numbers already used by another account
    const taken = await customerDao.isPhoneTakenDao(userId, normalizedPhone);
    if (taken) {
      return res.status(400).json({
        status: false,
        message: "This phone number is already registered to another account.",
      });
    }

    const emailRegex =
      /^[a-zA-Z0-9]+([._%+-][a-zA-Z0-9]+)*@([a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]\.)*[a-zA-Z0-9][a-zA-Z0-9-]{1,}[a-zA-Z0-9]\.[a-zA-Z]{2,}(?:\.[a-zA-Z]{2,})?$/;

    // Resolve target email from body, req.user, or database
    let targetEmail = (req.body.email && String(req.body.email).trim().toLowerCase()) || null;
    if (!targetEmail && req.user?.email) {
      targetEmail = String(req.user.email).trim().toLowerCase();
    }
    if (!targetEmail) {
      const profile = await customerDao.getCustomerProfileDao(userId);
      if (profile && profile.length > 0 && profile[0].email) {
        targetEmail = String(profile[0].email).trim().toLowerCase();
      }
    }

    if (req.body.email) {
      const cleanEmail = String(req.body.email).trim();
      if (
        cleanEmail.includes(" ") ||
        cleanEmail.includes("..") ||
        cleanEmail.startsWith(".") ||
        cleanEmail.endsWith(".") ||
        !emailRegex.test(cleanEmail)
      ) {
        return res.status(400).json({ status: false, message: "Invalid email address" });
      }

      const isEmailTaken = await customerDao.isEmailTakenDao(userId, cleanEmail);
      if (isEmailTaken) {
        return res.status(400).json({ status: false, message: "Email already exists" });
      }
    }

    // Determine method: SMS for Sri Lanka (+94), email for all other countries
    const method = phoneCode === "+94" ? "sms" : "email";

    if (method === "email") {
      if (!targetEmail || !emailRegex.test(targetEmail)) {
        return res.status(400).json({
          status: false,
          message: "A valid email address is required to receive verification code for overseas numbers.",
        });
      }
    }

    const lockoutKeys = userAuthEp.getSignupLockoutKeys(
      targetEmail || req.user?.email,
      phoneCode,
      normalizedPhone
    );
    const lockoutStatus = userAuthEp.checkSignupLockout(lockoutKeys);
    if (lockoutStatus.locked) {
      return res.status(429).json({
        status: false,
        isRateLimited: true,
        retryAfter: lockoutStatus.remainingSec,
        message: "Too many verification attempts. Please try again after 15 minutes.",
      });
    }

    // Generate 5-digit OTP (Risk 4.B)
    const otp = crypto.randomInt(10000, 100000).toString();
    const referenceId = uuidv4();
    phoneOtpAttempts.delete(referenceId);
    const expiresAt = new Date(Date.now() + 4 * 60 * 1000); // 4 minutes

    await authDao.saveOtpDao(referenceId, targetEmail || req.user?.email || null, otp, expiresAt);

    // Stateless session token carrying the intended new phone and email
    const phoneChangeToken = jwt.sign(
      { userId, phoneCode, phoneNumber: normalizedPhone, email: targetEmail },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    if (method === "sms") {
      try {
        const cleanDigits = String(normalizedPhone).replace(/^0+/, "");
        const fullPhone = `+${phoneCode.replace(/\+/g, "")}${cleanDigits}`;
        console.log(`[Phone Change OTP] Generated OTP for user ${userId} (${fullPhone}): ${otp}`);
        await userAuthEp.sendShoutoutSms(fullPhone, otp);
        console.log(`[SMS] Phone change OTP sent to ${fullPhone}`);
      } catch (smsErr) {
        console.error("❌ Failed to send Shoutout SMS for phone change:", smsErr.message);
        return res.status(500).json({
          status: false,
          message: "Failed to send SMS verification code. Please try again later.",
        });
      }
    } else {
      try {
        await userAuthEp.sendEmailOtp(targetEmail, otp, {
          title: "Verify Your Mobile Number",
          subject: "Polygon Mobile Number Update Verification",
          introText: "You recently requested to update your mobile number for your Polygon account.",
          actionText: "To verify and complete this mobile number update, please use the following One-Time Password (OTP):",
          instructionText: "Enter this OTP in the Polygon app to verify and update your mobile number.",
        });
        console.log(`[Email] Phone change OTP sent to ${targetEmail}`);
      } catch (emailErr) {
        console.error("❌ Failed to send email OTP for phone change:", emailErr.message);
        return res.status(500).json({
          status: false,
          message: "Failed to send verification email. Please try again later.",
        });
      }
    }

    return res.status(200).json({
      status: true,
      method,
      referenceId,
      signupToken: phoneChangeToken,
      message: method === "sms"
        ? "Verification code has been sent to your new mobile number."
        : "Verification code has been sent to your email address.",
    });
  } catch (error) {
    console.error("❌ Send phone change OTP error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

// ---------- Verify phone change OTP and update the number ----------
exports.verifyPhoneChange = asyncHandler(async (req, res) => {
  try {
    const { code, referenceId, signupToken, accountDetails } = req.body;

    if (!code || !referenceId || !signupToken) {
      return res.status(400).json({
        status: false,
        message: "code, referenceId and signupToken are required.",
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(signupToken, process.env.JWT_SECRET);
    } catch (tokenErr) {
      return res.status(400).json({
        status: false,
        message: "Verification session has expired or is invalid.",
      });
    }

    const { userId, phoneCode, phoneNumber, email: tokenEmail } = decoded;
    const lockoutKeys = userAuthEp.getSignupLockoutKeys(
      tokenEmail || req.user?.email,
      phoneCode,
      phoneNumber
    );

    const lockoutStatus = userAuthEp.checkSignupLockout(lockoutKeys);
    if (lockoutStatus.locked) {
      return res.status(429).json({
        status: false,
        isRateLimited: true,
        retryAfter: lockoutStatus.remainingSec,
        message: "Too many verification attempts. Please try again after 15 minutes.",
      });
    }

    const otpRecord = await authDao.getOtpDao(referenceId);
    if (!otpRecord) {
      return res.status(400).json({ status: false, message: "Invalid verification code." });
    }
    if (new Date() > new Date(otpRecord.expiresAt)) {
      await authDao.deleteOtpDao(referenceId);
      return res.status(400).json({ status: false, message: "Verification code has expired." });
    }
    if (otpRecord.otp !== code) {
      return res.status(400).json({
        status: false,
        message: "Incorrect verification code. Please try again.",
      });
    }

    phoneOtpAttempts.delete(referenceId);
    userAuthEp.clearSignupLockout(lockoutKeys);

    const updateResult = await customerDao.updateUserPhoneDao(
      userId,
      phoneCode,
      phoneNumber
    );
    if (!updateResult || updateResult.affectedRows === 0) {
      return res.status(404).json({ status: false, message: "User not found." });
    }

    // Apply the rest of the edited account details (name, email, company, etc.)
    if (accountDetails && typeof accountDetails === "object") {
      accountDetails.title = accountDetails.title || "Mr";
      if (accountDetails.email) {
        const cleanEmail = String(accountDetails.email).trim();
        const emailRegex =
          /^[a-zA-Z0-9]+([._%+-][a-zA-Z0-9]+)*@([a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]\.)*[a-zA-Z0-9][a-zA-Z0-9-]{1,}[a-zA-Z0-9]\.[a-zA-Z]{2,}(?:\.[a-zA-Z]{2,})?$/;
        if (
          cleanEmail.includes(" ") ||
          cleanEmail.includes("..") ||
          cleanEmail.startsWith(".") ||
          cleanEmail.endsWith(".") ||
          !emailRegex.test(cleanEmail)
        ) {
          return res.status(400).json({ status: false, message: "Invalid email address" });
        }
        const isEmailTaken = await customerDao.isEmailTakenDao(userId, cleanEmail);
        if (isEmailTaken) {
          return res.status(400).json({ status: false, message: "Email already exists" });
        }
      }
      await customerDao.updateUserDetailsDao(userId, accountDetails);
    }

    await authDao.deleteOtpDao(referenceId);

    return res.status(200).json({
      status: true,
      message: "Your mobile number has been updated successfully.",
    });
  } catch (error) {
    console.error("❌ Verify phone change error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

// ---------- Resend phone change OTP ----------
exports.resendPhoneChangeOtp = asyncHandler(async (req, res) => {
  try {
    const { signupToken } = req.body;

    if (!signupToken) {
      return res.status(400).json({ status: false, message: "signupToken is required." });
    }

    let decoded;
    try {
      decoded = jwt.verify(signupToken, process.env.JWT_SECRET);
    } catch (tokenErr) {
      return res.status(400).json({
        status: false,
        message: "Verification session has expired or is invalid.",
      });
    }

    const { userId, phoneCode, phoneNumber, email: tokenEmail } = decoded;

    let targetEmail = tokenEmail || (req.user?.email ? String(req.user.email).trim().toLowerCase() : null);
    if (!targetEmail) {
      const profile = await customerDao.getCustomerProfileDao(userId);
      if (profile && profile.length > 0 && profile[0].email) {
        targetEmail = String(profile[0].email).trim().toLowerCase();
      }
    }

    const lockoutKeys = userAuthEp.getSignupLockoutKeys(
      targetEmail || req.user?.email,
      phoneCode,
      phoneNumber
    );

    const lockoutStatus = userAuthEp.checkSignupLockout(lockoutKeys);
    if (lockoutStatus.locked) {
      return res.status(429).json({
        status: false,
        isRateLimited: true,
        retryAfter: lockoutStatus.remainingSec,
        message: "Too many verification attempts. Please try again after 15 minutes.",
      });
    }

    const method = phoneCode === "+94" ? "sms" : "email";

    if (method === "email" && !targetEmail) {
      return res.status(400).json({
        status: false,
        message: "A valid email address is required to receive verification code for overseas numbers.",
      });
    }

    const otp = crypto.randomInt(10000, 100000).toString();
    const referenceId = uuidv4();
    phoneOtpAttempts.delete(referenceId);
    const expiresAt = new Date(Date.now() + 4 * 60 * 1000);

    await authDao.saveOtpDao(referenceId, targetEmail || req.user?.email || null, otp, expiresAt);

    const newSignupToken = jwt.sign(
      { userId, phoneCode, phoneNumber, email: targetEmail },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    if (method === "sms") {
      try {
        const cleanDigits = String(phoneNumber).replace(/[^0-9]/g, "").replace(/^0+/, "");
        const fullPhone = `+${phoneCode.replace(/\+/g, "")}${cleanDigits}`;
        console.log(`[Phone Change OTP Resend] Generated OTP for user ${userId} (${fullPhone}): ${otp}`);
        await userAuthEp.sendShoutoutSms(fullPhone, otp);
        console.log(`[SMS] Phone change OTP resent to ${fullPhone}`);
      } catch (smsErr) {
        console.error("❌ Failed to send Shoutout SMS on phone change resend:", smsErr.message);
        return res.status(500).json({
          status: false,
          message: "Failed to resend SMS verification code. Please try again later.",
        });
      }
    } else {
      try {
        await userAuthEp.sendEmailOtp(targetEmail, otp, {
          title: "Verify Your Mobile Number",
          subject: "Polygon Mobile Number Update Verification",
          introText: "You recently requested to update your mobile number for your Polygon account.",
          actionText: "To verify and complete this mobile number update, please use the following One-Time Password (OTP):",
          instructionText: "Enter this OTP in the Polygon app to verify and update your mobile number.",
        });
        console.log(`[Email] Phone change OTP resent to ${targetEmail}`);
      } catch (emailErr) {
        console.error("❌ Failed to send email OTP on phone change resend:", emailErr.message);
        return res.status(500).json({
          status: false,
          message: "Failed to resend verification email. Please try again later.",
        });
      }
    }

    return res.status(200).json({
      status: true,
      method,
      referenceId,
      signupToken: newSignupToken,
      message: method === "sms"
        ? "Verification code has been resent to your new mobile number."
        : "Verification code has been resent to your email address.",
    });
  } catch (error) {
    console.error("❌ Resend phone change OTP error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

// ---------- Update Credit Balance (Clear Balance) ----------
exports.updateCreditBalance = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const { creditBalance, reference, transactionId, checkoutId } = req.body;

    if (creditBalance === undefined || creditBalance === null) {
      return res.status(400).json({
        status: false,
        message: "creditBalance is required",
      });
    }

    const amountToAdd = parseFloat(creditBalance);
    if (isNaN(amountToAdd) || amountToAdd <= 0) {
      return res.status(400).json({
        status: false,
        message: "Valid creditBalance amount is required",
      });
    }

    const result = await customerDao.updateCreditBalanceDao(userId, amountToAdd, {
      reference,
      transactionId,
      checkoutId,
    });

    return res.status(200).json({
      status: true,
      message: "Credit balance updated successfully",
      data: result,
    });
  } catch (error) {
    console.error("❌ Update credit balance error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

// ---------- Upload Customer Profile Image ----------
exports.uploadProfileImage = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;

    if (!req.file) {
      return res.status(400).json({
        status: false,
        message: "No image file provided",
      });
    }

    const imageUrl = await uploadFileToS3(
      req.file.buffer,
      req.file.originalname,
      "profile-images"
    );

    try {
      const existingUser = await customerDao.getCustomerProfileDao(userId);
      const oldImage = existingUser?.[0]?.image;
      if (oldImage && oldImage !== imageUrl) {
        const deleteFromR2 = require("../middlewares/s3delete");
        await deleteFromR2(oldImage);
      }
    } catch (delErr) {
      console.warn(" ⚠️ Failed to delete previous profile image from R2:", delErr.message);
    }

    await customerDao.updateProfileImageDao(userId, imageUrl);

    return res.status(200).json({
      status: true,
      message: "Profile image uploaded successfully",
      data: {
        imageUrl,
      },
    });
  } catch (error) {
    console.error("❌ Profile image upload error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});

exports.getDeliveryEligibility = asyncHandler(async (req, res) => {
  try {
    const userId = req.user.id;
    const result = await customerDao.getDeliveryEligibilityDao(userId);
    return res.status(200).json({
      status: true,
      hasDeliveredOrder: result.hasDeliveredOrder,
      nearestCity: result.nearestCity,
    });
  } catch (error) {
    console.error("❌ Delivery eligibility fetch error:", error);
    return res.status(500).json({ status: false, message: error.message });
  }
});
