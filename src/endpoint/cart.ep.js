const asyncHandler = require("express-async-handler");
const cartDao = require("../dao/cart.dao");
const productDao = require("../dao/product.dao");

/**
 * Helper to get or create cart for user
 */
const getOrCreateCart = async (userId, buyerType = "Retail") => {
  let cart = await cartDao.getCartByUserIdDao(userId);
  if (!cart) {
    const cartId = await cartDao.createCartDao(userId, buyerType);
    cart = { id: cartId, userId, buyerType };
  }
  return cart;
};

/**
 * Helper to remove Add-on packages from cartpackage when they are no longer
 * linked to any active/enabled Main package currently in the cart.
 */
const pruneOrphanedAddOnPackages = async (cartId, packages) => {
  const pkgList = Array.isArray(packages) ? packages : [];
  const activeMainPackageIds = pkgList
    .filter(
      (pkg) =>
        String(pkg.useOfPack || "Main") !== "Add-on" &&
        pkg.status === "Enabled" &&
        Number(pkg.isValid) === 1,
    )
    .map((pkg) => pkg.packageId);

  const addOnsByMainId = await productDao.getAddOnsForPackagesDao(activeMainPackageIds);
  const validLinkedAddOnIds = new Set();
  Object.values(addOnsByMainId || {}).forEach((list) => {
    (list || []).forEach((ao) => validLinkedAddOnIds.add(Number(ao.id)));
  });

  const orphanedAddOnIds = pkgList
    .filter(
      (pkg) =>
        String(pkg.useOfPack || "Main") === "Add-on" &&
        !validLinkedAddOnIds.has(Number(pkg.packageId)),
    )
    .map((pkg) => Number(pkg.packageId));

  if (orphanedAddOnIds.length > 0) {
    await cartDao.removePackagesFromCartDao(cartId, orphanedAddOnIds);
  }

  const orphanedSet = new Set(orphanedAddOnIds);
  const remainingPackages = pkgList.filter(
    (pkg) => !orphanedSet.has(Number(pkg.packageId)),
  );

  return { remainingPackages, addOnsByMainId };
};

/**
 * GET /api/cart/user-cart
 * Retrieves current active cart from DB for authenticated user
 */
exports.getUserCart = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const buyerType = req.user.buyerType || "Retail";
  const cart = await cartDao.getCartByUserIdDao(userId);

  if (!cart) {
    return res.status(200).json({
      status: true,
      message: "Cart is empty",
      data: {
        cartId: 0,
        packages: [],
        products: [],
      },
    });
  }

  // Clean up any cross-contamination items that might have been saved in error
  if (buyerType.toLowerCase() === "wholesale") {
    await cartDao.clearCartPackagesDao(cart.id);
    await cartDao.removeMismatchedCartProductsDao(cart.id, "Wholesale");
  } else {
    await cartDao.removeMismatchedCartProductsDao(cart.id, "Retail");
  }

  const products = await cartDao.getCartProductsDao(cart.id);
  const rawPackages = buyerType.toLowerCase() === "wholesale" ? [] : await cartDao.getCartPackagesDao(cart.id);

  // Prune add-ons whose Main package was removed or disabled, and fetch linked active add-ons
  const { remainingPackages: packages, addOnsByMainId } =
    buyerType.toLowerCase() === "wholesale"
      ? { remainingPackages: [], addOnsByMainId: {} }
      : await pruneOrphanedAddOnPackages(cart.id, rawPackages);

  // Format packages to include totalItems, useOfPack, and linked addOnPacks
  const formattedPackages = await Promise.all(
    packages.map(async (pkg) => {
      const items = await productDao.getAllPackageItemsDao(pkg.packageId);
      const totalItems = items.reduce((sum, item) => sum + (item.quantity || 1), 0);
      const useOfPack = pkg.useOfPack || "Main";
      const isUnavailable = pkg.status !== "Enabled" || Number(pkg.isValid) !== 1;
      return {
        id: pkg.packageId,
        name: pkg.name,
        image: pkg.image,
        price: parseFloat(pkg.price) || 0,
        quantity: pkg.quantity,
        totalItems: totalItems || 1,
        isUnavailable,
        packageType: pkg.packageType || null,
        useOfPack,
        endDate: pkg.endDate || null,
        addOnPacks:
          useOfPack === "Main" && !isUnavailable
            ? addOnsByMainId[Number(pkg.packageId)] || []
            : [],
      };
    })
  );

  // Format products
  const formattedProducts = products.map((prod) => {
    const rawStartVal = parseFloat(prod.startValue) || 1;
    const dbUnitType = (prod.unitType || "g").toLowerCase();
    const currentUnit = (prod.unit || (dbUnitType === "kg" && rawStartVal < 1 ? "g" : dbUnitType)).toLowerCase();

    const rawChangeBy = parseFloat(prod.changeby) > 0
      ? parseFloat(prod.changeby)
      : (parseFloat(prod.startValue) > 0 ? parseFloat(prod.startValue) : (dbUnitType === "kg" ? 0.5 : 500));

    // Convert value according to unit
    const convertVal = (val, isG) => {
      if (isG) {
        return (dbUnitType === "kg" || val <= 10) ? Math.round(val * 1000) : Math.round(val);
      } else {
        return (dbUnitType === "kg" || val <= 10) ? parseFloat(val.toFixed(3)) : parseFloat((val / 1000).toFixed(3));
      }
    };

    const minWeight = convertVal(rawStartVal, currentUnit === "g");
    const stepVal = convertVal(rawChangeBy, currentUnit === "g");
    const currentWeight = parseFloat(prod.quantity) || minWeight;

    const rawMaxVal =
      prod.maxQuantity != null && String(prod.maxQuantity).trim() !== ""
        ? parseFloat(prod.maxQuantity)
        : null;
    const maxWeight =
      rawMaxVal != null && !isNaN(rawMaxVal) && rawMaxVal > 0
        ? convertVal(rawMaxVal, currentUnit === "g")
        : undefined;


    return {
      id: prod.productId,
      name: prod.name,
      image: prod.image,
      price: parseFloat(prod.normalPrice) || 0,
      normalPrice: parseFloat(prod.normalPrice) || 0,
      discountedPrice: parseFloat(prod.discountedPrice) || 0,
      comPrice: parseFloat(prod.comPrice) || 0,
      weight: currentWeight,
      unit: currentUnit,
      minimumWeight: minWeight,
      maxWeight: maxWeight,
      maxQuantity: rawMaxVal != null && !isNaN(rawMaxVal) && rawMaxVal > 0 ? rawMaxVal : undefined,
      step: stepVal,
      isUnavailable: prod.isEnable !== 1,
    };
  });

  return res.status(200).json({
    status: true,
    message: "Cart retrieved successfully",
    data: {
      cartId: cart.id,
      packages: formattedPackages,
      products: formattedProducts,
    },
  });
});

/**
 * POST /api/cart/product
 * Adds or updates an ala carte product in DB cart
 */
exports.addOrUpdateCartProduct = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const buyerType = req.user.buyerType || "Retail";
  const { productId, quantity, unit = "g" } = req.body;

  if (!productId || !quantity || quantity <= 0) {
    return res.status(400).json({
      status: false,
      message: "Valid productId and quantity are required",
    });
  }

  // Validate product buyer type matches user buyer type
  const productBuyerType = await cartDao.getProductBuyerTypeDao(productId);
  if (productBuyerType && productBuyerType.toLowerCase() !== buyerType.toLowerCase()) {
    return res.status(400).json({
      status: false,
      message: `Cannot add a ${productBuyerType} product to a ${buyerType} user's cart`,
    });
  }

  const cart = await getOrCreateCart(userId, buyerType);
  const existing = await cartDao.checkProductInCartDao(cart.id, productId);

  if (existing) {
    await cartDao.updateProductQtyInCartDao(cart.id, productId, quantity, unit);
  } else {
    await cartDao.addProductToCartDao(cart.id, productId, quantity, unit);
  }

  return res.status(200).json({
    status: true,
    message: "Cart product updated successfully",
    data: { cartId: cart.id, productId, quantity, unit },
  });
});

/**
 * POST /api/cart/package
 * Adds or updates a package in DB cart
 */
exports.addOrUpdateCartPackage = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const buyerType = req.user.buyerType || "Retail";
  const { packageId, quantity = 1 } = req.body;

  if (buyerType.toLowerCase() === "wholesale") {
    return res.status(400).json({
      status: false,
      message: "Packages are not available for wholesale users",
    });
  }

  if (!packageId || !quantity || quantity <= 0) {
    return res.status(400).json({
      status: false,
      message: "Valid packageId and quantity are required",
    });
  }

  const cart = await getOrCreateCart(userId, buyerType);
  const existing = await cartDao.checkPackageInCartDao(cart.id, packageId);

  if (existing) {
    await cartDao.updatePackageQtyInCartDao(cart.id, packageId, quantity);
  } else {
    await cartDao.addPackageToCartDao(cart.id, packageId, quantity);
  }

  return res.status(200).json({
    status: true,
    message: "Cart package updated successfully",
    data: { cartId: cart.id, packageId, quantity },
  });
});

/**
 * DELETE /api/cart/product/:productId
 * Removes product from DB cart
 */
exports.removeCartProduct = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const productId = req.params.productId || req.body.productId;

  if (!productId) {
    return res.status(400).json({ status: false, message: "productId is required" });
  }

  await cartDao.removeProductFromUserCartsDao(userId, productId);

  return res.status(200).json({
    status: true,
    message: "Product removed from cart",
  });
});

/**
 * DELETE /api/cart/package/:packageId
 * Removes package from DB cart
 */
exports.removeCartPackage = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const packageId = req.params.packageId || req.body.packageId;

  if (!packageId) {
    return res.status(400).json({ status: false, message: "packageId is required" });
  }

  await cartDao.removePackageFromUserCartsDao(userId, packageId);

  const cart = await cartDao.getCartByUserIdDao(userId);
  if (cart) {
    const remaining = await cartDao.getCartPackagesDao(cart.id);
    await pruneOrphanedAddOnPackages(cart.id, remaining);
  }

  return res.status(200).json({
    status: true,
    message: "Package removed from cart",
  });
});

/**
 * DELETE /api/cart/clear
 * Clears entire cart for user
 */
exports.clearCart = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  await cartDao.clearCartByUserIdDao(userId);

  return res.status(200).json({
    status: true,
    message: "Cart cleared successfully",
  });
});

