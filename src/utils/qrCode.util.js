const QRCode = require("qrcode");
const uploadFileToS3 = require("../middlewares/s3upload");

/**
 * Generate a QR code image buffer for an invoice number and upload it to S3.
 * Returns the uploaded URL, or throws if `throwOnError` is true and generation/upload fails.
 */
const generateAndUploadQRCode = async (
    invoiceNum,
    { throwOnError = false } = {},
) => {
    if (!invoiceNum) {
        if (throwOnError) {
            throw new Error("Invoice number is required for QR code generation");
        }
        return null;
    }

    try {
        const qrCodeBuffer = await QRCode.toBuffer(String(invoiceNum), {
            errorCorrectionLevel: "H",
            type: "png",
            width: 300,
            margin: 1,
        });

        const qrCodeUrl = await uploadFileToS3(
            qrCodeBuffer,
            `qr-${invoiceNum}.png`,
            "qrcodes/invoices",
        );

        if (!qrCodeUrl) {
            throw new Error(`QR code upload returned empty URL for invoice ${invoiceNum}`);
        }

        return qrCodeUrl;
    } catch (error) {
        console.error("❌ Error generating or uploading QR code:", error);
        if (throwOnError) {
            throw error;
        }
        return null;
    }
};

module.exports = {
    generateAndUploadQRCode,
};
