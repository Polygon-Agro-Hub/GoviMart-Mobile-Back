const express = require('express');
const router = express.Router();
const orderEp = require("../endpoint/order.ep");
const packageReviewEp = require("../endpoint/package-review.ep");
const authMiddleware = require("../middlewares/auth.middleware");

// Package review and customization routes
router.get("/package/packing-limit", authMiddleware, packageReviewEp.getPackingTargetSlots);
router.get("/package/review/:orderId", authMiddleware, packageReviewEp.getOrderPackageReview);
router.post("/package/replace-item", authMiddleware, packageReviewEp.replacePackageItem);
router.post("/package/reset-item", authMiddleware, packageReviewEp.resetPackageItem);
router.post("/package/confirm-review", authMiddleware, packageReviewEp.confirmPackageReview);
router.post("/confirm-order", authMiddleware, packageReviewEp.confirmOrderWithLivePrices);
router.post("/pay-reminder-order", authMiddleware, orderEp.payReminderOrder);
router.post("/package/cancel-order", authMiddleware, packageReviewEp.cancelPackageOrder);
router.post("/package/cancel-before-confirm", authMiddleware, packageReviewEp.cancelOrderBeforeConfirm);

router.get("/order-history", authMiddleware, orderEp.getRetailOrderHistory);
router.get("/pickup-centers", authMiddleware, orderEp.getPickupCenters);
router.get("/delivery-cities", authMiddleware, orderEp.getDeliveryCities);
router.get("/coupons", authMiddleware, orderEp.getAvailableCoupons);
router.get("/recurring-order/:parentOrderId", authMiddleware, orderEp.getRecurringOrderDetails);
router.get("/pausable-dates/:orderId", authMiddleware, orderEp.getPausableDates);
router.get("/paused-dates/:orderId", authMiddleware, orderEp.getPausedDates);

router.post("/pause-orders", authMiddleware, orderEp.pauseOrders);
router.post("/cancel-subscription", authMiddleware, orderEp.cancelSubscription);
router.post("/check-coupon", authMiddleware, orderEp.checkCouponAvalability);
router.post("/create-order", authMiddleware, orderEp.createOrder);

router.get("/invoice/:orderId", authMiddleware, orderEp.getInvoiceByOrderId);
router.get("/confirmed-subscription-check", authMiddleware, orderEp.checkConfirmedSubscriptionOnDate);
router.get("/schedule-orders", authMiddleware, orderEp.getOrdersForSheduleDateEndpoint);
router.get("/schedule-orders/:sheduleDate", authMiddleware, orderEp.getOrdersForSheduleDateEndpoint);
router.get("/order-confirmation/subscription/:orderId/:sheduleDate", authMiddleware, orderEp.getSubscriptionDeliveryConfirmation);
router.get("/cancel/additional-items/:orderId", authMiddleware, orderEp.getOrderCancelAdditionalItems);
router.get("/:orderId", authMiddleware, orderEp.getRetailOrderById);
router.get('/packages/:orderId', authMiddleware, orderEp.getOrderPackages);
router.get("/additional-items/:orderId", authMiddleware, orderEp.getOrderAdditionalItems);

router.get('/delivered-total/:userId', authMiddleware, orderEp.getDeliveredOrdersTotal);

module.exports = router;