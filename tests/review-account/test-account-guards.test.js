const mockFetch = jest.fn();
global.fetch = mockFetch;
globalThis.fetch = mockFetch;

const { sendSms } = require("../../src/services/sms/sms.service");
const { sendGiveawayVoucherEmail } = require("../../src/services/email/giveaway-voucher-email.service");
const { triggerSalesDashNotification } = require("../../src/services/salesdash-notification-service");
const { isTestPhone, isTestEmail, getSinkEmail, isTestUserId } = require("../../src/services/test-account.service");
const nodemailer = require("nodemailer");
const { resolveCustomerUserId } = require("../../src/services/polygon-notification-service");

// Mock test-account.service
jest.mock("../../src/services/test-account.service", () => ({
    isTestPhone: jest.fn(),
    isTestEmail: jest.fn(),
    getSinkEmail: jest.fn(),
    isTestUserId: jest.fn(),
}));

// Mock nodemailer
const mockSendMail = jest.fn().mockResolvedValue({ messageId: "test-id", accepted: ["test@example.com"] });
jest.mock("nodemailer", () => ({
    createTransport: jest.fn(() => ({
        sendMail: mockSendMail,
    })),
}));

// Mock database to avoid connection issues during tests
jest.mock("../../src/startup/database", () => ({
    collectionofficer: {
        promise: () => ({
            query: jest.fn().mockResolvedValue([[]]),
        }),
        query: jest.fn(),
    },
}));

// Mock salesdash notification dependencies
jest.mock("../../src/services/polygon-notification-service", () => ({
    resolveCustomerUserId: jest.fn(),
}));

describe("Test Account Guards", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        process.env.SHOUTOUT_API_KEY = "mock-api-key";
        process.env.EMAIL_USER = "test@example.com";
        process.env.EMAIL_PASS = "password";
        mockFetch.mockReset();
    });

    describe("sendSms Guard", () => {
        it("1. should NOT call fetch when isTestPhone resolves true, and returns success", async () => {
            isTestPhone.mockResolvedValue(true);
            const destinationPhone = "0771234567";
            const message = "Test message";

            const result = await sendSms(destinationPhone, message);

            expect(isTestPhone).toHaveBeenCalled();
            expect(mockFetch).not.toHaveBeenCalled();
            expect(result).toEqual({ success: true, suppressed: true });
        });

        it("2. should call fetch when isTestPhone resolves false", async () => {
            isTestPhone.mockResolvedValue(false);
            mockFetch.mockResolvedValue({
                ok: true,
                json: async () => ({ referenceId: "REF123" }),
            });

            const destinationPhone = "0771234567";
            const message = "Real message";

            const result = await sendSms(destinationPhone, message);

            expect(isTestPhone).toHaveBeenCalled();
            expect(mockFetch).toHaveBeenCalled();
            expect(result.success).toBe(true);
            expect(result.referenceId).toBe("REF123");
        });
    });

    describe("sendGiveawayVoucherEmail Guard", () => {
        it("3a. should send to REVIEW_SINK_EMAIL for a test email", async () => {
            isTestEmail.mockResolvedValue(true);
            getSinkEmail.mockReturnValue("sink@example.com");
            
            const voucher = { code: "VOUCHER123", type: "fixed", fixDiscount: 100 };
            const customerEmail = "test@user.com";
            const customerName = "Test User";

            const result = await sendGiveawayVoucherEmail({ customerEmail, customerName, voucher });

            expect(isTestEmail).toHaveBeenCalledWith("test@user.com");
            expect(mockSendMail).toHaveBeenCalledWith(expect.objectContaining({
                to: "sink@example.com",
                subject: expect.stringContaining("[REVIEW]"),
            }));
            expect(result).toBeDefined();
            expect(result.messageId).toBe("test-id");
        });

        it("3b. should send to real recipient when isTestEmail resolves false", async () => {
            isTestEmail.mockResolvedValue(false);
            getSinkEmail.mockReturnValue("sink@example.com");

            const voucher = { code: "VOUCHER123", type: "fixed", fixDiscount: 100 };
            const customerEmail = "real@user.com";
            const customerName = "Real User";

            const result = await sendGiveawayVoucherEmail({ customerEmail, customerName, voucher });

            expect(isTestEmail).toHaveBeenCalledWith("real@user.com");
            expect(mockSendMail).toHaveBeenCalledWith(expect.objectContaining({
                to: "real@user.com",
            }));
            expect(mockSendMail).not.toHaveBeenCalledWith(expect.objectContaining({
                subject: expect.stringContaining("[REVIEW]"),
            }));
            expect(result.messageId).toBe("test-id");
        });
    });

    describe("triggerSalesDashNotification Guard", () => {
        it("4. should NOT call fetch for a test account's order", async () => {
            resolveCustomerUserId.mockResolvedValue(123);
            isTestUserId.mockResolvedValue(true);

            const params = {
                orderId: 1001,
                title: "Test Order",
                message: "Test message",
                eventType: "order_placed",
                data: { salesAgentId: 456 } // Avoid resolveSalesAgentId
            };

            const result = await triggerSalesDashNotification(params);

            expect(isTestUserId).toHaveBeenCalledWith(123);
            expect(mockFetch).not.toHaveBeenCalled();
            expect(result).toBe(true);
        });
    });
});
