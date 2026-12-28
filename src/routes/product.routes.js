const express = require('express');
const router = express.Router();
const productEp = require("../endpoint/product.ep");

//----------------------package-product function routes ------------------------
router.get("/all-product", productEp.getAllProduct);
//get all product by category
router.get("/by-category", productEp.getProductsByCategory);

router.get("/package-details/:packageId", productEp.getPackageDetails);
router.get("/package-addons/:mainId", productEp.getPackageAddons);
router.get("/by-product-type/:productTypeId", productEp.getProductsByProductType);

//Get all banners
router.get("/slides", productEp.getAllSlides);

// Check availability of cart items (products + packages) by their IDs
router.post("/check-availability", productEp.checkAvailability);

// Webhook endpoint to broadcast package updates to all connected mobile clients
router.post("/notify-update", productEp.notifyPackageUpdate);

router.get(
    "/package-item-products/:productTypeId",
    productEp.getPackageItemProducts,
);

module.exports = router;
