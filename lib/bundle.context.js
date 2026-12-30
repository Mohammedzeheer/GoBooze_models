/*
 * Database side of the bundle engine: loads prices, stock, category limits and
 * usage, then evaluates a whole cart. Shared by the product, cart and order
 * services so the cart a customer sees and the order they pay for agree.
 */
const crypto = require("crypto");
const mongoose = require("mongoose");
const {
  variantModel,
  productModel,
  collectionModel,
  stockModel,
  orderModel,
  bundleModel,
} = require("../index");
const E = require("./bundle.engine");

const idStr = (v) => (v == null ? "" : String(v._id || v));
const toId = (v) => (mongoose.isValidObjectId(v) ? new mongoose.Types.ObjectId(idStr(v)) : null);
const round2 = E.round2;

/** "per_line" (today's website rule) or "per_category"; set once GoBooze confirms. */
const LIMIT_MODE = process.env.BUNDLE_PURCHASE_LIMIT_MODE === "per_category" ? "per_category" : "per_line";

/**
 * The price a customer pays today for one variant at a store, worked out the
 * same way as the order flows: store selling price minus the sale discount.
 */
function priceAtStore(variant, storeId) {
  let sellingPrice = Number(variant.sellingPrice) || 0;
  let discount = Number(variant.discount) || 0;
  let discountType = variant.discountType || "percentage";
  const sp = storeId && (variant.storePricing || []).find((p) => idStr(p.storeId) === idStr(storeId));
  if (sp) {
    sellingPrice = Number(sp.sellingPrice) || 0;
    discount = Number(sp.discount) || 0;
    discountType = sp.discountType || discountType;
  }
  const salePerUnit = discountType === "amount" ? discount : (sellingPrice * discount) / 100;
  return { sellingPrice, salePerUnit, unitPrice: Math.max(0, sellingPrice - salePerUnit) };
}

/** Map<variantId, info> in the shape the engine expects (+ sellingPrice, salePerUnit). */
async function loadVariantInfo(variantIds, storeId) {
  const ids = [...new Set((variantIds || []).map(idStr))].map(toId).filter(Boolean);
  if (!ids.length) return new Map();
  const variants = await variantModel
    .find({ _id: { $in: ids } })
    .select("variantName variantImage slug quantity sellingPrice discount discountType storePricing status products")
    .lean();
  const products = await productModel
    .find({ _id: { $in: variants.map((v) => v.products).filter(Boolean) } })
    .select("productName category subCategory status")
    .lean();
  const productById = new Map(products.map((p) => [idStr(p._id), p]));
  const categories = await collectionModel
    .find({ _id: { $in: products.map((p) => p.category).filter(Boolean) } })
    .select("quantity")
    .lean();
  const limitByCategory = new Map(categories.map((c) => [idStr(c._id), Number(c.quantity) || null]));

  const out = new Map();
  for (const v of variants) {
    const product = productById.get(idStr(v.products)) || {};
    const price = priceAtStore(v, storeId);
    out.set(idStr(v._id), {
      variantId: idStr(v._id),
      productId: idStr(v.products),
      name: v.variantName,
      image: v.variantImage || "",
      slug: v.slug || "",
      unitPrice: round2(price.unitPrice),
      sellingPrice: round2(price.sellingPrice),
      salePerUnit: price.salePerUnit,
      packSize: Number(v.quantity) || 1,
      categoryId: idStr(product.category),
      subCategoryId: idStr(product.subCategory),
      purchaseLimit: limitByCategory.get(idStr(product.category)) || null,
      active: v.status !== "inactive" && product.status !== "inactive",
    });
  }
  return out;
}

/** Map<productId, units in stock at the store>. */
async function loadStock(productIds, storeId) {
  const ids = [...new Set((productIds || []).map(idStr))].map(toId).filter(Boolean);
  const store = toId(storeId);
  if (!ids.length || !store) return new Map();
  const rows = await stockModel
    .find({ product_id: { $in: ids }, store_id: store })
    .select("product_id number_of_products")
    .lean();
  return new Map(rows.map((r) => [idStr(r.product_id), Number(r.number_of_products) || 0]));
}

/** Map<bundleId, bundles (or sets) this customer already paid for>. */
async function loadUsage(userId, bundleIds) {
  const user = toId(userId);
  const ids = [...new Set((bundleIds || []).map(idStr))].map(toId).filter(Boolean);
  if (!user || !ids.length) return new Map();
  const rows = await orderModel.aggregate([
    // Paid orders count towards a customer's limit; cancelled ones give it back.
    { $match: { user_id: user, transaction_status: "completed", order_status: { $ne: "cancelled" }, "bundles.bundleId": { $in: ids } } },
    { $unwind: "$bundles" },
    { $match: { "bundles.bundleId": { $in: ids } } },
    { $group: { _id: "$bundles.bundleId", used: { $sum: "$bundles.bundleQuantity" } } },
  ]);
  return new Map(rows.map((r) => [idStr(r._id), r.used || 0]));
}

/** Every variant a bundle's groups make eligible (listed items + collections). */
async function loadEligibleVariantIds(bundle) {
  const listed = [];
  const collectionIds = [];
  const subCollectionIds = [];
  for (const g of bundle.groups || []) {
    for (const i of g.items || []) listed.push(idStr(i.variantId));
    collectionIds.push(...(g.collectionIds || []).map(toId).filter(Boolean));
    subCollectionIds.push(...(g.subCollectionIds || []).map(toId).filter(Boolean));
  }
  let fromCollections = [];
  if (collectionIds.length || subCollectionIds.length) {
    const products = await productModel
      .find({
        status: { $ne: "inactive" },
        $or: [{ category: { $in: collectionIds } }, { subCategory: { $in: subCollectionIds } }],
      })
      .select("_id")
      .lean();
    const variants = await variantModel
      .find({ products: { $in: products.map((p) => p._id) }, status: { $ne: "inactive" } })
      .select("_id")
      .lean();
    fromCollections = variants.map((v) => idStr(v._id));
  }
  return [...new Set([...listed, ...fromCollections])];
}

/** Bundles the customer can currently get (status/dates are re-checked by the engine). */
async function loadLiveBundles(filter = {}) {
  const now = new Date();
  return bundleModel
    .find({
      isDeleted: { $ne: true },
      status: { $in: ["active", "scheduled"] },
      type: { $in: E.M1_TYPES },
      $and: [
        { $or: [{ validFrom: null }, { validFrom: { $lte: now } }] },
        { $or: [{ validTill: null }, { validTill: { $gte: now } }] },
      ],
      ...filter,
    })
    .sort({ "display.sortOrder": 1, createdAt: -1 })
    .lean();
}

/**
 * Everything the engine needs for a set of variants at a store.
 * extraProductIds: products whose stock is needed beyond the variants' own.
 */
async function buildContext({ variantIds, storeId, userId, bundleIds }) {
  const variants = await loadVariantInfo(variantIds, storeId);
  const stock = await loadStock([...variants.values()].map((v) => v.productId), storeId);
  const usage = userId ? await loadUsage(userId, bundleIds) : new Map();
  return { variants, stock, usage, storeId: idStr(storeId), now: new Date() };
}

/** Stable key for one bundle selection, so the same selection merges in the cart. */
function selectionKey(bundleId, components) {
  const parts = (components || [])
    .map((c) => `${idStr(c.variantId)}x${c.perBundleQuantity}`)
    .sort()
    .join(",");
  return crypto.createHash("sha1").update(`${idStr(bundleId)}|${parts}`).digest("hex").slice(0, 16);
}

/**
 * Evaluate a whole cart: packaged bundles, automatic offers, purchase limits and
 * stock across every line. cartItems are cart_item docs with variant_id as an id
 * or populated doc, plus their `bundle` tag.
 *
 * Returns {
 *   groups[]        one per packaged bundle selection (ok, code, reason, pricing)
 *   automatic       { applied[], nearMisses[], totalDiscount, lineDiscounts }
 *   problems[]      { code, reason, lineKey?, variantId? } — any problem blocks checkout
 *   lockedCartIds   lines priced by a bundle (sale discount handled separately)
 *   couponExcludedCartIds  locked lines whose bundle doesn't allow coupons
 *   lineSnapshots   Map<cartId, order_products.bundle snapshot>
 *   orderBundles    order.bundles snapshot
 *   bundleDiscountAmount   extra saving from bundles, on top of sale prices
 *   lockedSaleDiscount     the sale discount on locked lines (kept, not compared with coupons)
 *   hasBundles
 * }
 */
async function resolveCart({ cartItems, storeId, userId }) {
  const lines = (cartItems || [])
    .filter((ci) => ci && ci.variant_id)
    .map((ci) => ({
      cartId: idStr(ci._id),
      variantId: idStr(ci.variant_id),
      quantity: Number(ci.quantity) || 0,
      bundle: ci.bundle || null,
    }));

  const packagedLines = lines.filter((l) => l.bundle && l.bundle.bundleId);
  const regularLines = lines.filter((l) => !(l.bundle && l.bundle.bundleId));

  const packagedIds = [...new Set(packagedLines.map((l) => idStr(l.bundle.bundleId)))];
  const packagedBundles = packagedIds.length
    ? await bundleModel.find({ _id: { $in: packagedIds.map(toId) } }).lean()
    : [];
  const bundleById = new Map(packagedBundles.map((b) => [idStr(b._id), b]));
  const automaticBundles = regularLines.length
    ? await loadLiveBundles({ type: { $in: ["quantity", "discount"] } })
    : [];

  const ctx = await buildContext({
    variantIds: lines.map((l) => l.variantId),
    storeId,
    userId,
    bundleIds: [...packagedIds, ...automaticBundles.map((b) => idStr(b._id))],
  });

  const problems = [];
  const groups = [];
  const lineSnapshots = new Map();
  const orderBundles = [];
  const lockedCartIds = new Set();
  const couponExcludedCartIds = new Set();
  let bundleDiscountCents = 0;

  // ── packaged bundles, one group per selection (lineKey) ──
  const byKey = new Map();
  for (const l of packagedLines) {
    const key = l.bundle.lineKey || `${idStr(l.bundle.bundleId)}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(l);
  }
  const usedInCart = new Map(); // bundleId -> quantity already counted in this cart
  for (const [lineKey, groupLines] of byKey) {
    const bundleId = idStr(groupLines[0].bundle.bundleId);
    const bundle = bundleById.get(bundleId);
    const bundleQuantity = Number(groupLines[0].bundle.bundleQuantity) || 1;
    const result = { lineKey, bundleId, bundleQuantity, cartIds: groupLines.map((l) => l.cartId), bundle };

    // Count earlier selections of the same bundle towards its limits.
    const priorUsage = new Map(ctx.usage);
    priorUsage.set(bundleId, (ctx.usage.get(bundleId) || 0) + (usedInCart.get(bundleId) || 0));
    const selection = groupLines.map((l) => ({
      variantId: l.variantId,
      quantity: Number(l.bundle.perBundleQuantity) || 1,
    }));
    const r = E.evaluatePackaged(bundle, { selection, quantity: bundleQuantity }, { ...ctx, usage: priorUsage });
    usedInCart.set(bundleId, (usedInCart.get(bundleId) || 0) + bundleQuantity);

    let refusal = r.ok ? null : r;
    if (!refusal) {
      // The cart must hold exactly what the bundle needs (admin may have edited it).
      const want = new Map(r.components.map((c) => [c.variantId, c.perBundleQuantity * bundleQuantity]));
      const have = new Map();
      for (const l of groupLines) have.set(l.variantId, (have.get(l.variantId) || 0) + l.quantity);
      const same = want.size === have.size && [...want].every(([v, q]) => have.get(v) === q);
      if (!same) {
        refusal = { code: "BUNDLE_CHANGED", reason: `${bundle.name} has changed. Please remove it and add it again.` };
      }
    }
    if (refusal) {
      problems.push({ code: refusal.code, reason: refusal.reason, lineKey, bundleId });
      groups.push({ ...result, ok: false, code: refusal.code, reason: refusal.reason });
      continue;
    }

    groups.push({ ...result, ok: true, pricing: r.pricing });
    bundleDiscountCents += Math.round(r.pricing.total.savings * 100);
    const items = [];
    for (const pl of r.pricing.lines) {
      const cartLine = groupLines.find((l) => l.variantId === pl.variantId);
      lockedCartIds.add(cartLine.cartId);
      if (!bundle.allowCoupons) couponExcludedCartIds.add(cartLine.cartId);
      lineSnapshots.set(cartLine.cartId, {
        bundleId: bundle._id,
        bundleCode: bundle.bundleCode,
        name: bundle.name,
        type: bundle.type,
        lineKey,
        bundleQuantity,
        perBundleQuantity: pl.perBundleQuantity,
        unitOriginalPrice: pl.unitOriginalPrice,
        originalTotal: pl.originalTotal,
        allocatedTotal: pl.allocatedTotal,
        discount: pl.discount,
      });
      items.push({
        variantId: toId(pl.variantId),
        variantName: pl.name,
        quantity: pl.quantity,
        unitOriginalPrice: pl.unitOriginalPrice,
        allocatedTotal: pl.allocatedTotal,
      });
    }
    orderBundles.push({
      bundleId: bundle._id,
      bundleCode: bundle.bundleCode,
      name: bundle.name,
      type: bundle.type,
      behaviour: "packaged",
      lineKey,
      bundleQuantity,
      originalTotal: r.pricing.total.original,
      price: r.pricing.total.price,
      discount: r.pricing.total.savings,
      allowCoupons: !!bundle.allowCoupons,
      items,
      rulesSnapshot: { groups: bundle.groups, pricing: bundle.pricing, limits: bundle.limits, conditions: bundle.conditions },
    });
  }

  // ── automatic offers on the regular lines ──
  const automatic = E.applyAutomaticBundles(automaticBundles, regularLines, ctx);
  for (const a of automatic.applied) {
    const b = a.bundle;
    bundleDiscountCents += Math.round(a.discount * 100);
    const items = [];
    for (const c of a.consumed) {
      const info = ctx.variants.get(c.variantId);
      if (c.discount > 0) {
        lockedCartIds.add(c.cartId);
        if (!b.allowCoupons) couponExcludedCartIds.add(c.cartId);
      }
      const prev = lineSnapshots.get(c.cartId);
      lineSnapshots.set(c.cartId, {
        bundleId: b._id,
        bundleCode: b.bundleCode,
        name: b.name,
        type: b.type,
        lineKey: null,
        bundleQuantity: a.sets,
        perBundleQuantity: null,
        unitOriginalPrice: info ? info.unitPrice : null,
        originalTotal: round2((prev ? prev.originalTotal : 0) + c.originalTotal),
        allocatedTotal: round2((prev ? prev.allocatedTotal : 0) + c.originalTotal - c.discount),
        discount: round2((prev ? prev.discount : 0) + c.discount),
      });
      items.push({
        variantId: toId(c.variantId),
        variantName: info ? info.name : "",
        quantity: c.quantity,
        unitOriginalPrice: info ? info.unitPrice : null,
        allocatedTotal: round2(c.originalTotal - c.discount),
      });
    }
    orderBundles.push({
      bundleId: b._id,
      bundleCode: b.bundleCode,
      name: b.name,
      type: b.type,
      behaviour: "automatic",
      lineKey: null,
      bundleQuantity: a.sets,
      originalTotal: a.originalTotal,
      price: round2(a.originalTotal - a.discount),
      discount: a.discount,
      allowCoupons: !!b.allowCoupons,
      items,
      rulesSnapshot: { groups: b.groups, pricing: b.pricing, limits: b.limits, conditions: b.conditions },
    });
  }

  const hasBundles = packagedLines.length > 0 || automatic.applied.length > 0;

  if (hasBundles) {
    // ── purchase limits across the whole order (requirement 10) ──
    for (const v of E.checkPurchaseLimits(lines, ctx, LIMIT_MODE)) problems.push(v);

    // ── stock across every line: a product can be both loose and in a bundle ──
    const needByProduct = new Map();
    for (const l of lines) {
      const info = ctx.variants.get(l.variantId);
      if (!info) continue;
      const row = needByProduct.get(info.productId) || { units: 0, name: info.name, variantId: l.variantId };
      row.units += l.quantity * (info.packSize || 1);
      needByProduct.set(info.productId, row);
    }
    for (const [pid, row] of needByProduct) {
      if ((ctx.stock.get(pid) || 0) < row.units) {
        problems.push({ code: E.CODES.OUT_OF_STOCK, reason: `${row.name} is out of stock`, variantId: row.variantId });
      }
    }
  }

  // The sale discount already on bundle-priced lines. Order flows keep it
  // outside their "coupon vs sale price" comparison.
  let lockedSaleDiscount = 0;
  for (const cartId of lockedCartIds) {
    const l = lines.find((x) => x.cartId === cartId);
    const info = l && ctx.variants.get(l.variantId);
    if (info) lockedSaleDiscount += info.salePerUnit * l.quantity;
  }

  return {
    groups,
    automatic,
    problems,
    lockedCartIds,
    couponExcludedCartIds,
    lineSnapshots,
    orderBundles,
    bundleDiscountAmount: bundleDiscountCents / 100,
    lockedSaleDiscount: round2(lockedSaleDiscount),
    hasBundles,
    ctx,
  };
}

module.exports = {
  LIMIT_MODE,
  priceAtStore,
  loadVariantInfo,
  loadStock,
  loadUsage,
  loadEligibleVariantIds,
  loadLiveBundles,
  buildContext,
  selectionKey,
  resolveCart,
};
