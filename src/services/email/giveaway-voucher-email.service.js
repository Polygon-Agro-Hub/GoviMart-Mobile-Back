const fs = require("fs");
const path = require("path");
const nodemailer = require("nodemailer");
const dayjs = require("dayjs");
const { isTestEmail, getSinkEmail } = require("../test-account.service.js");
const utc = require("dayjs/plugin/utc");
const timezone = require("dayjs/plugin/timezone");

dayjs.extend(utc);
dayjs.extend(timezone);

const TZ = "Asia/Colombo";
const ASSETS_DIR = path.join(__dirname, "..", "..", "assets");
const TEMPLATE_PATH = path.join(ASSETS_DIR, "giveaway-voucher-email-template.html");
const BANNER_CANDIDATE_PATHS = [
    path.join(ASSETS_DIR, "coupon", "voucher-banner.png"),
    path.join(ASSETS_DIR, "voucher-banner.png"),
    path.join(ASSETS_DIR, "coupon", "Free Voucher Gift Box Banner 2.png"),
];
const BANNER_CID = "voucher-banner";
const DEFAULT_STORE_URL = "https://polygon.lk";

const escapeHtml = (value) =>
    String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");

const formatCurrency = (amount) =>
    (parseFloat(amount) || 0).toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    });

const getOrdinal = (n) => {
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
};

const formatValidUntil = (endDate) => {
    if (!endDate) return null;
    const d = dayjs(endDate).tz(TZ);
    if (!d.isValid()) return null;
    const dayOrdinal = getOrdinal(d.date());
    const monthYear = d.format("MMMM YYYY");
    return `${dayOrdinal} ${monthYear}`;
};

const isFreeDeliveryType = (type) => {
    const t = String(type || "").trim().toLowerCase();
    return t === "free delivery" || t === "free delivary" || (t.includes("free") && t.includes("deliv"));
};

const getDiscountLabels = (voucher) => {
    const typeLower = String(voucher?.type || "").trim().toLowerCase();

    if (isFreeDeliveryType(voucher?.type)) {
        return {
            headline: "Free Delivery on",
            term: "Free Delivery",
        };
    }

    if (typeLower === "percentage") {
        const pct = Number(voucher?.percentage) || 0;
        const label = `${pct}% OFF`;
        return {
            headline: label,
            term: label,
        };
    }

    // Default / Fixed Amount
    const fix = formatCurrency(voucher?.fixDiscount);
    const label = `Rs. ${fix} OFF`;
    return {
        headline: label,
        term: label,
    };
};

const buildTermsListHtml = (voucher) => {
    const { term } = getDiscountLabels(voucher);
    const items = [`<li>Discount: ${escapeHtml(term)}</li>`];

    const hasMinLimit = Number(voucher?.checkLimit) === 1 && Number(voucher?.priceLimit) > 0;
    if (hasMinLimit) {
        items.push(`<li>Minimum order value: Rs. ${escapeHtml(formatCurrency(voucher.priceLimit))}</li>`);
    }

    const isPackageOnly =
        String(voucher?.applicatedTo || "").trim().toLowerCase() === "package only";
    if (isPackageOnly) {
        items.push("<li>Cart must include at least one package.</li>");
    }

    const validUntil = formatValidUntil(voucher?.endDate);
    if (validUntil) {
        items.push(
            `<li>Valid until: <strong style="color: #111827;">${escapeHtml(validUntil)}</strong></li>`
        );
    }

    return items.join("\n                ");
};

const getBannerConfig = () => {
    const resolvedBannerPath = BANNER_CANDIDATE_PATHS.find((candidate) => fs.existsSync(candidate));
    if (resolvedBannerPath) {
        return {
            src: `cid:${BANNER_CID}`,
            attachment: {
                filename: "voucher-banner.png",
                path: resolvedBannerPath,
                cid: BANNER_CID,
            },
        };
    }

    const fallbackUrl =
        process.env.GIVEAWAY_BANNER_URL ||
        (process.env.R2_ENDPOINT ? `${process.env.R2_ENDPOINT}/assets/voucher-banner.png` : null);

    return {
        src: fallbackUrl,
        attachment: null,
    };
};

const buildGiveawayVoucherEmailHtml = ({ customerName, voucher }) => {
    const safeName = escapeHtml(String(customerName || "Customer").trim() || "Customer");
    const safeCode = escapeHtml(String(voucher?.code || "").trim().toUpperCase());
    const { headline } = getDiscountLabels(voucher);
    const termsHtml = buildTermsListHtml(voucher);
    const storeUrl = escapeHtml(process.env.WEB_STORE_URL || DEFAULT_STORE_URL);
    const subject = "🎉 Congratulations! You've Won a FREE Gift Coupon from Polygon!";

    const logoUrl =
        (process.env.R2_ENDPOINT ? `${process.env.R2_ENDPOINT}/assets/polygon-logo.png` : null) ||
        "https://pub-c6c0c1ff8b3448d7a26dde3ec91eb3a5.r2.dev/assets/polygon-logo.png";
    const logoHtml = `<img src="${escapeHtml(logoUrl)}" alt="Polygon" width="150" style="display: block; width: 150px; max-width: 150px; height: auto; margin: 0 auto; border: 0; outline: none; text-decoration: none;" />`;

    const banner = getBannerConfig();
    const bannerHtml = banner.src
        ? `<img src="${escapeHtml(banner.src)}" alt="A Gift Just for You! FREE VOUCHER!" style="display: block; width: 100%; max-width: 600px; height: auto; border: 0; outline: none; text-decoration: none;" />`
        : "";

    const year = new Date().getFullYear().toString();
    const attachments = banner.attachment ? [banner.attachment] : [];

    if (fs.existsSync(TEMPLATE_PATH)) {
        const rawTemplate = fs.readFileSync(TEMPLATE_PATH, "utf8");
        const html = rawTemplate
            .replace(/{{subject}}/g, escapeHtml(subject))
            .replace("{{logo_placeholder}}", logoHtml)
            .replace("{{banner_placeholder}}", bannerHtml)
            .replace("{{customer_name}}", safeName)
            .replace("{{discount_headline}}", escapeHtml(headline))
            .replace("{{coupon_code}}", safeCode)
            .replace("{{terms_items}}", termsHtml)
            .replace(/{{store_url}}/g, storeUrl)
            .replace(/{{year}}/g, year);

        return { subject, html, attachments };
    }

    const fallbackHtml = `
      <div style="font-family: Arial, sans-serif; padding: 20px; max-width: 600px; margin: 0 auto;">
        <div style="text-align: center; margin-bottom: 16px;">${logoHtml}</div>
        <h2 style="text-align: center;">${escapeHtml(subject)}</h2>
        ${bannerHtml}
        <p><strong>Dear ${safeName},</strong></p>
        <p>We're excited to reward you with a special gift! Enjoy <strong>${escapeHtml(headline)}</strong> your next order at polygon.lk.</p>
        <p style="text-align: center;"><strong>Your Exclusive Coupon Code:</strong><br/><span style="font-size: 28px; font-weight: 800;">${safeCode}</span></p>
        <p><strong>Coupon Terms &amp; Conditions:</strong></p>
        <ul>${termsHtml}</ul>
        <p>Thank you,<br/><strong>Polygon Team</strong></p>
      </div>
    `;

    return { subject, html: fallbackHtml, attachments };
};

const createTransporter = () =>
    nodemailer.createTransport({
        host: process.env.EMAIL_HOST || "smtp.gmail.com",
        port: parseInt(process.env.EMAIL_PORT, 10) || 587,
        secure: false,
        auth: {
            user: process.env.EMAIL_USER,
            pass: process.env.EMAIL_PASS,
        },
        tls: { rejectUnauthorized: false },
    });

/**
 * Send a giveaway voucher email to a customer.
 * Throws if SMTP credentials/recipient are missing or sending fails so caller does not mark isSended = 1.
 */
exports.sendGiveawayVoucherEmail = async ({ customerEmail, customerName, voucher }) => {
    let recipient = String(customerEmail || "").trim();
    if (!recipient) {
        throw new Error("Customer email is missing");
    }
    if (!voucher || !voucher.code) {
        throw new Error("Giveaway voucher details are missing");
    }
    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
        throw new Error("Email service credentials are not configured");
    }

    let { subject, html, attachments } = buildGiveawayVoucherEmailHtml({
        customerName,
        voucher,
    });

    const sinkEmail = getSinkEmail();
    if (sinkEmail && (await isTestEmail(recipient))) {
        console.log(`[GiveawayEmail] Test email detected: ${recipient}. Redirecting to sink: ${sinkEmail}`);
        recipient = sinkEmail;
        subject = `[REVIEW] ${subject}`;
    }
    const { headline, term } = getDiscountLabels(voucher);
    const validUntil = formatValidUntil(voucher.endDate);
    const minLimitText =
        Number(voucher.checkLimit) === 1 && Number(voucher.priceLimit) > 0
            ? `\n- Minimum order value: Rs. ${formatCurrency(voucher.priceLimit)}`
            : "";
    const pkgText =
        String(voucher.applicatedTo || "").trim().toLowerCase() === "package only"
            ? "\n- Cart must include at least one package."
            : "";
    const validText = validUntil ? `\n- Valid until: ${validUntil}` : "";

    const transporter = createTransporter();
    console.log(
        `📧 [GiveawayEmail] Sending voucher ${String(voucher.code).trim().toUpperCase()} to ${recipient}...`
    );
    try {
        const info = await transporter.sendMail({
            from: {
                name: "Polygon",
                address: process.env.EMAIL_FROM || process.env.EMAIL_USER,
            },
            to: recipient,
            subject,
            html,
            text:
                `Dear ${String(customerName || "Customer").trim() || "Customer"},\n\n` +
                `We're excited to reward you with a special gift! Enjoy ${headline} your next order at polygon.lk.\n\n` +
                `Your Exclusive Coupon Code: ${String(voucher.code).trim().toUpperCase()}\n\n` +
                `Coupon Terms & Conditions:\n- Discount: ${term}${minLimitText}${pkgText}${validText}\n\n` +
                `Thank you,\nPolygon Team`,
            attachments,
        });

        console.log(
            `📧 [GiveawayEmail] Mail sent to ${recipient} (messageId=${info?.messageId || "n/a"}, accepted=${JSON.stringify(info?.accepted || [])})`
        );
        return info;
    } catch (err) {
        console.error(
            `❌ [GiveawayEmail] Failed sending voucher ${voucher.code} to ${recipient}:`,
            err.message
        );
        throw err;
    }
};

exports.buildGiveawayVoucherEmailHtml = buildGiveawayVoucherEmailHtml;
exports.formatValidUntil = formatValidUntil;
