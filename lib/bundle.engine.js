/*
 * GoBooze bundle engine — the single source of truth for bundle rules and prices.
 *
 * Pure functions: no database, no network. Callers load the data and pass it in:
 *
 *   ctx.variants  Map<variantId, {
 *                   variantId, productId, name, unitPrice,   // unitPrice = what the customer pays today at this store (sale price included)
 *                   packSize,                                 // variant.quantity: stock units per variant (6-pack = 6)
 *                   categoryId, subCategoryId,
 *                   purchaseLimit,                            // category.quantity (null = no limit)
 *                   active }>                                 // false = hidden / inactive
 *   ctx.stock     Map<productId, units available at the store>
 *   ctx.storeId   fulfilment store
 *   ctx.now       Date (defaults to now)
 *   ctx.usage     Map<bundleId, units / sets this customer already bought> (optional)
 *
 * Every money value is rounded to cents. Every refusal carries a stable `code`
 * and a customer-facing `reason`.
 */

const CODES = {
  BUNDLE_NOT_FOUND: "BUNDLE_NOT_FOUND",
  UNSUPPORTED_TYPE: "UNSUPPORTED_TYPE",
  BUNDLE_INACTIVE: "BUNDLE_INACTIVE",
  BUNDLE_NOT_STARTED: "BUNDLE_NOT_STARTED",
  BUNDLE_EXPIRED: "BUNDLE_EXPIRED",
  NOT_AT_STORE: "NOT_AT_STORE",
  SOLD_OUT: "SOLD_OUT",
  CUSTOMER_LIMIT_REACHED: "CUSTOMER_LIMIT_REACHED",
  ORDER_LIMIT_REACHED: "ORDER_LIMIT_REACHED",
  INVALID_QUANTITY: "INVALID_QUANTITY",
  ITEM_NOT_ELIGIBLE: "ITEM_NOT_ELIGIBLE",
  TOO_FEW_ITEMS: "TOO_FEW_ITEMS",
  TOO_MANY_ITEMS: "TOO_MANY_ITEMS",
  ITEM_LIMIT: "ITEM_LIMIT",
  REPEAT_NOT_ALLOWED: "REPEAT_NOT_ALLOWED",
  ITEM_UNAVAILABLE: "ITEM_UNAVAILABLE",
  OUT_OF_STOCK: "OUT_OF_STOCK",
  NOT_QUALIFIED: "NOT_QUALIFIED",
  MIN_PURCHASE_NOT_MET: "MIN_PURCHASE_NOT_MET",
  PURCHASE_LIMIT: "PURCHASE_LIMIT",
};

const M1_TYPES = ["fixed", "mix_match", "quantity", "discount"];
const PACKAGED = ["fixed", "mix_match", "build_your_own", "gift"];

// ── small helpers ────────────────────────────────────────────────────────────
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const posNum = (v) => (isNum(v) && v > 0 ? v : null);
const idStr = (v) => (v == null ? "" : String(v._id || v));
const cents = (v) => Math.round((Number(v) || 0) * 100);
const money = (c) => Math.round(c) / 100; // cents -> dollars
const round2 = (v) => money(cents(v));
const fmt = (v) => `$${round2(v).toFixed(2).replace(/\.00$/, "")}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const fail = (code, reason, extra = {}) => ({ ok: false, code, reason, ...extra });

function behaviourOf(type) {
  return PACKAGED.includes(type) ? "packaged" : "automatic";
}

/** Lowest / highest units a group accepts. requiredQuantity wins over min/max. */
function groupBounds(group) {
  const req = posNum(group.requiredQuantity);
  if (req) return { min: req, max: req };
  return {
    min: posNum(group.minQuantity) || 1,
    max: posNum(group.maxQuantity) || Infinity,
  };
}

function isEligible(group, info) {
  if (!info) return false;
  const v = idStr(info.variantId);
  if ((group.items || []).some((i) => idStr(i.variantId) === v)) return true;
  if ((group.collectionIds || []).some((c) => idStr(c) === idStr(info.categoryId))) return true;
  if ((group.subCollectionIds || []).some((c) => idStr(c) === idStr(info.subCategoryId))) return true;
  return false;
}

function itemCap(group, variantId) {
  const item = (group.items || []).find((i) => idStr(i.variantId) === idStr(variantId));
  return item ? posNum(item.maxQuantity) : null;
}

/**
 * Split totalCents across weights in proportion, in whole cents, so the parts
 * always add up exactly. The rounding remainder goes to the largest weights.
 */
function allocate(totalCents, weights) {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (sum <= 0) return weights.map((_, i) => (i === 0 ? totalCents : 0));
  const raw = weights.map((w) => (totalCents * w) / sum);
  const out = raw.map(Math.floor);
  let rest = totalCents - out.reduce((s, v) => s + v, 0);
  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r), w: weights[i] }))
    .sort((a, b) => b.frac - a.frac || b.w - a.w);
  for (let k = 0; rest > 0; k = (k + 1) % order.length, rest--) out[order[k].i] += 1;
  return out;
}

// ── status and availability ─────────────────────────────────────────────────

/** draft | paused | scheduled | active | expired | deleted, from the stored status and the dates. */
function effectiveStatus(bundle, now = new Date()) {
  if (!bundle) return "deleted";
  if (bundle.isDeleted) return "deleted";
  if (bundle.status === "draft" || bundle.status === "paused") return bundle.status;
  if (bundle.status === "expired") return "expired";
  if (bundle.validTill && now > new Date(bundle.validTill)) return "expired";
  if (bundle.validFrom && now < new Date(bundle.validFrom)) return "scheduled";
  return "active";
}

/**
 * Can this customer buy `quantity` of this bundle right now at this store?
 * Returns null when yes, otherwise a refusal.
 */
function checkAvailability(bundle, ctx = {}, quantity = 1) {
  if (!bundle) return fail(CODES.BUNDLE_NOT_FOUND, "This bundle isn't available");
  if (!M1_TYPES.includes(bundle.type)) {
    return fail(CODES.UNSUPPORTED_TYPE, "This bundle isn't available yet");
  }
  const now = ctx.now || new Date();
  const status = effectiveStatus(bundle, now);
  if (status === "scheduled") {
    return fail(CODES.BUNDLE_NOT_STARTED, `This offer starts on ${new Date(bundle.validFrom).toDateString()}`);
  }
  if (status === "expired") return fail(CODES.BUNDLE_EXPIRED, "This offer has ended");
  if (status !== "active") return fail(CODES.BUNDLE_INACTIVE, "This bundle isn't available right now");

  const stores = (bundle.availability && bundle.availability.storeIds) || [];
  if (stores.length && !stores.some((s) => idStr(s) === idStr(ctx.storeId))) {
    return fail(CODES.NOT_AT_STORE, "This bundle isn't available in your delivery area");
  }

  const limits = bundle.limits || {};
  if (posNum(limits.maxPerOrder) && quantity > limits.maxPerOrder) {
    return fail(CODES.ORDER_LIMIT_REACHED, `Limit of ${limits.maxPerOrder} per order`, {
      allowed: limits.maxPerOrder,
    });
  }
  if (posNum(limits.maxTotalSales)) {
    const left = limits.maxTotalSales - (limits.currentTotalSales || 0);
    if (left <= 0) return fail(CODES.SOLD_OUT, "This bundle has sold out", { allowed: 0 });
    if (quantity > left) {
      return fail(CODES.SOLD_OUT, `Only ${left} left`, { allowed: left });
    }
  }
  if (posNum(limits.maxPerCustomer)) {
    const used = (ctx.usage && ctx.usage.get(idStr(bundle._id))) || 0;
    const left = limits.maxPerCustomer - used;
    if (left <= 0) {
      return fail(CODES.CUSTOMER_LIMIT_REACHED, "You've reached the limit for this bundle", { allowed: 0 });
    }
    if (quantity > left) {
      return fail(CODES.CUSTOMER_LIMIT_REACHED, `You can buy ${left} more of this bundle`, { allowed: left });
    }
  }
  return null;
}

/** How many more units / sets the limits allow (Infinity when unlimited). */
function remainingAllowance(bundle, ctx = {}) {
  const l = bundle.limits || {};
  let left = Infinity;
  if (posNum(l.maxPerOrder)) left = Math.min(left, l.maxPerOrder);
  if (posNum(l.maxTotalSales)) left = Math.min(left, l.maxTotalSales - (l.currentTotalSales || 0));
  if (posNum(l.maxPerCustomer)) {
    const used = (ctx.usage && ctx.usage.get(idStr(bundle._id))) || 0;
    left = Math.min(left, l.maxPerCustomer - used);
  }
  return Math.max(0, left);
}

// ── packaged bundles (fixed, mix & match) ───────────────────────────────────

/**
 * Turn the customer's selection into the bundle's components (one bundle's worth).
 * fixed: the admin's items; the selection is ignored.
 * mix_match: selection = [{ variantId, quantity, groupKey? }].
 */
function resolveSelection(bundle, selection, ctx) {
  const groups = bundle.groups || [];
  if (!groups.length) return fail(CODES.ITEM_UNAVAILABLE, "This bundle has no products");

  if (bundle.type === "fixed") {
    const components = [];
    for (const g of groups) {
      for (const item of g.items || []) {
        components.push({
          groupKey: g.key || "main",
          variantId: idStr(item.variantId),
          perBundleQuantity: posNum(item.quantity) || 1,
        });
      }
    }
    return { ok: true, components: mergeComponents(components) };
  }

  // mix_match (and, later, build_your_own): validate each group's picks.
  const picks = mergeComponents(
    (selection || []).map((s) => ({
      groupKey: s.groupKey || null,
      variantId: idStr(s.variantId),
      perBundleQuantity: s.quantity,
    }))
  );
  if (!picks.length) return fail(CODES.TOO_FEW_ITEMS, "Choose your products to build this bundle");

  const perGroup = new Map(groups.map((g) => [g.key || "main", []]));
  for (const p of picks) {
    if (!Number.isInteger(p.perBundleQuantity) || p.perBundleQuantity < 1) {
      return fail(CODES.INVALID_QUANTITY, "Each product needs a quantity of at least 1");
    }
    const info = ctx.variants && ctx.variants.get(p.variantId);
    const group =
      (p.groupKey && groups.find((g) => (g.key || "main") === p.groupKey)) ||
      groups.find((g) => isEligible(g, info));
    if (!group || !isEligible(group, info)) {
      return fail(CODES.ITEM_NOT_ELIGIBLE, `${info ? info.name : "A product"} isn't part of this bundle`, {
        variantId: p.variantId,
      });
    }
    if (group.allowRepeat === false && p.perBundleQuantity > 1) {
      return fail(CODES.REPEAT_NOT_ALLOWED, `Choose ${info.name} only once`, { variantId: p.variantId });
    }
    const cap = itemCap(group, p.variantId);
    if (cap && p.perBundleQuantity > cap) {
      return fail(CODES.ITEM_LIMIT, `Choose up to ${cap} of ${info.name}`, { variantId: p.variantId, allowed: cap });
    }
    p.groupKey = group.key || "main";
    perGroup.get(p.groupKey).push(p);
  }

  for (const g of groups) {
    const { min, max } = groupBounds(g);
    const chosen = perGroup.get(g.key || "main").reduce((s, p) => s + p.perBundleQuantity, 0);
    const label = g.name ? ` from ${g.name}` : "";
    if (chosen < min) {
      return fail(CODES.TOO_FEW_ITEMS, `Choose ${plural(min - chosen, "more item")}${label}`, {
        groupKey: g.key || "main",
        selected: chosen,
        required: min,
      });
    }
    if (chosen > max) {
      return fail(CODES.TOO_MANY_ITEMS, `Remove ${plural(chosen - max, "item")}${label}`, {
        groupKey: g.key || "main",
        selected: chosen,
        required: max,
      });
    }
  }
  return { ok: true, components: picks };
}

function mergeComponents(list) {
  const byKey = new Map();
  for (const c of list) {
    const key = `${c.groupKey || ""}|${c.variantId}`;
    const prev = byKey.get(key);
    if (prev) prev.perBundleQuantity += Number(c.perBundleQuantity) || 0;
    else byKey.set(key, { ...c, perBundleQuantity: Number(c.perBundleQuantity) });
  }
  return [...byKey.values()];
}

/**
 * Stock check for components x bundleQuantity, plus any units the rest of the
 * cart already needs (ctx.reservedUnits: Map<productId, units>).
 */
function checkComponentStock(components, bundleQuantity, ctx) {
  const need = new Map();
  for (const c of components) {
    const info = ctx.variants && ctx.variants.get(c.variantId);
    if (!info || info.active === false || !(info.unitPrice > 0)) {
      return fail(CODES.ITEM_UNAVAILABLE, `${info ? info.name : "A product in this bundle"} is unavailable`, {
        variantId: c.variantId,
      });
    }
    const pid = idStr(info.productId);
    const units = c.perBundleQuantity * bundleQuantity * (posNum(info.packSize) || 1);
    need.set(pid, (need.get(pid) || { units: 0, name: info.name, variantId: c.variantId }));
    need.get(pid).units += units;
  }
  for (const [pid, n] of need) {
    const reserved = (ctx.reservedUnits && ctx.reservedUnits.get(pid)) || 0;
    const have = (ctx.stock && ctx.stock.get(pid)) || 0;
    if (have - reserved < n.units) {
      return fail(CODES.OUT_OF_STOCK, `${n.name} is out of stock`, { variantId: n.variantId });
    }
  }
  return null;
}

/**
 * Price one bundle and split the price across its components.
 * The customer never pays more than buying the items separately today:
 * a fixed price above the items' current total is capped at that total.
 */
function priceComponents(bundle, components, bundleQuantity, ctx) {
  const lines = components.map((c) => {
    const info = ctx.variants.get(c.variantId);
    return {
      groupKey: c.groupKey,
      variantId: c.variantId,
      productId: idStr(info.productId),
      name: info.name,
      perBundleQuantity: c.perBundleQuantity,
      unitOriginalPrice: round2(info.unitPrice),
      perBundleOriginalCents: cents(info.unitPrice) * c.perBundleQuantity,
    };
  });
  const originalCents = lines.reduce((s, l) => s + l.perBundleOriginalCents, 0);
  const p = bundle.pricing || {};
  let priceCents = originalCents;
  if (p.method === "percent_off" && posNum(p.percentOff)) {
    let off = Math.round((originalCents * Math.min(p.percentOff, 100)) / 100);
    if (posNum(p.maxDiscountAmount)) off = Math.min(off, cents(p.maxDiscountAmount));
    priceCents = originalCents - off;
  } else if (p.method === "amount_off" && posNum(p.amountOff)) {
    priceCents = Math.max(0, originalCents - cents(p.amountOff));
  } else if (posNum(p.price)) {
    priceCents = Math.min(cents(p.price), originalCents);
  }
  const shares = allocate(priceCents, lines.map((l) => l.perBundleOriginalCents));
  const outLines = lines.map((l, i) => ({
    groupKey: l.groupKey,
    variantId: l.variantId,
    productId: l.productId,
    name: l.name,
    perBundleQuantity: l.perBundleQuantity,
    quantity: l.perBundleQuantity * bundleQuantity,
    unitOriginalPrice: l.unitOriginalPrice,
    originalTotal: money(l.perBundleOriginalCents * bundleQuantity),
    allocatedTotal: money(shares[i] * bundleQuantity),
    discount: money((l.perBundleOriginalCents - shares[i]) * bundleQuantity),
  }));
  return {
    perBundle: {
      original: money(originalCents),
      price: money(priceCents),
      savings: money(originalCents - priceCents),
    },
    bundleQuantity,
    total: {
      original: money(originalCents * bundleQuantity),
      price: money(priceCents * bundleQuantity),
      savings: money((originalCents - priceCents) * bundleQuantity),
    },
    priceCappedAtOriginal: bundle.pricing && bundle.pricing.method === "fixed_price" && posNum(p.price)
      ? cents(p.price) > originalCents
      : false,
    lines: outLines,
  };
}

/**
 * Everything needed to add a packaged bundle to the cart or accept it at checkout.
 * Returns { ok: true, components, pricing } or a refusal.
 */
function evaluatePackaged(bundle, { selection, quantity = 1 } = {}, ctx = {}) {
  if (bundle && behaviourOf(bundle.type) !== "packaged") {
    return fail(CODES.UNSUPPORTED_TYPE, "This offer applies automatically in your cart");
  }
  if (!Number.isInteger(quantity) || quantity < 1) {
    return fail(CODES.INVALID_QUANTITY, "Quantity must be at least 1");
  }
  const unavailable = checkAvailability(bundle, ctx, quantity);
  if (unavailable) return unavailable;
  const sel = resolveSelection(bundle, selection, ctx);
  if (!sel.ok) return sel;
  const stock = checkComponentStock(sel.components, quantity, ctx);
  if (stock) return stock;
  return { ok: true, components: sel.components, pricing: priceComponents(bundle, sel.components, quantity, ctx) };
}

/**
 * For listing pages: is a fixed bundle buyable at this store, and what does it cost?
 * mix_match shows its configured price ("from") without a selection.
 */
function previewBundle(bundle, ctx = {}) {
  const unavailable = checkAvailability(bundle, ctx, 1);
  const base = {
    bundleId: idStr(bundle && bundle._id),
    behaviour: bundle ? behaviourOf(bundle.type) : null,
    summary: bundle ? summaryText(bundle) : "",
  };
  if (unavailable) return { ...base, available: false, code: unavailable.code, reason: unavailable.reason };
  if (bundle.type === "fixed") {
    const r = evaluatePackaged(bundle, { quantity: 1 }, ctx);
    if (!r.ok) return { ...base, available: false, code: r.code, reason: r.reason };
    return { ...base, available: true, ...r.pricing.perBundle };
  }
  if (bundle.type === "mix_match") {
    // Any eligible product in stock? Otherwise the bundle can't be built here.
    const g = (bundle.groups || [])[0] || {};
    const options = eligibleOptions(bundle, ctx).filter((o) => o.available);
    const { min } = groupBounds(g);
    const units = options.reduce((s, o) => s + Math.min(o.maxSelectable, min), 0);
    if (units < min) {
      return { ...base, available: false, code: CODES.OUT_OF_STOCK, reason: "Not enough products in stock to build this bundle" };
    }
    const price = posNum(bundle.pricing && bundle.pricing.price);
    return { ...base, available: true, price: price ? round2(price) : null };
  }
  return { ...base, available: true };
}

/**
 * The products a customer can pick from (mix & match) with how many of each can
 * still be chosen for one bundle given stock and per-item caps.
 */
function eligibleOptions(bundle, ctx = {}) {
  const out = [];
  for (const g of bundle.groups || []) {
    const { max } = groupBounds(g);
    for (const [vid, info] of ctx.variants || []) {
      if (!isEligible(g, info)) continue;
      const pack = posNum(info.packSize) || 1;
      const inStock = Math.floor((((ctx.stock && ctx.stock.get(idStr(info.productId))) || 0) -
        ((ctx.reservedUnits && ctx.reservedUnits.get(idStr(info.productId))) || 0)) / pack);
      let maxSelectable = Math.max(0, Math.min(inStock, max));
      if (g.allowRepeat === false) maxSelectable = Math.min(maxSelectable, 1);
      const cap = itemCap(g, vid);
      if (cap) maxSelectable = Math.min(maxSelectable, cap);
      const available = info.active !== false && info.unitPrice > 0 && maxSelectable > 0;
      out.push({
        groupKey: g.key || "main",
        variantId: vid,
        name: info.name,
        unitPrice: round2(info.unitPrice),
        available,
        maxSelectable: available ? maxSelectable : 0,
      });
    }
  }
  return out;
}

// ── automatic offers (quantity, discount) ───────────────────────────────────

/** Expand cart lines into single units, most expensive first. */
function unitsFor(pool, group, ctx) {
  const units = [];
  for (const line of pool) {
    const info = ctx.variants && ctx.variants.get(line.variantId);
    if (!info || line.remaining <= 0 || !isEligible(group, info)) continue;
    for (let i = 0; i < line.remaining; i++) {
      units.push({ cartId: line.cartId, variantId: line.variantId, priceCents: cents(info.unitPrice) });
    }
  }
  return units.sort((a, b) => b.priceCents - a.priceCents);
}

/**
 * One automatic offer against the cart lines still free (pool).
 * Units are taken most expensive first, which gives the customer the best saving.
 * Returns { ok, sets, consumed[], originalTotal, discount } or a near-miss refusal.
 */
function evaluateAutomatic(bundle, pool, ctx = {}) {
  const unavailable = checkAvailability(bundle, ctx, 1);
  if (unavailable) return unavailable;
  const p = bundle.pricing || {};
  const allowance = remainingAllowance(bundle, ctx);
  const groups = bundle.groups || [];
  const name = bundle.display && bundle.display.badgeText ? bundle.display.badgeText : bundle.name;

  let sets = 0;
  let picked = []; // arrays of units, one per set

  if (bundle.type === "quantity") {
    const g = groups[0] || {};
    const n = posNum(g.requiredQuantity) || posNum(g.minQuantity) || 1;
    let units = unitsFor(pool, g, ctx);
    if (posNum(g.maxQuantity)) units = units.slice(0, g.maxQuantity);
    if (g.allowMix === false) {
      // Units of one variant only: take the variant that gives the most.
      const byVariant = new Map();
      for (const u of units) {
        if (!byVariant.has(u.variantId)) byVariant.set(u.variantId, []);
        byVariant.get(u.variantId).push(u);
      }
      units = [...byVariant.values()].sort(
        (a, b) => Math.floor(b.length / n) * b[0].priceCents - Math.floor(a.length / n) * a[0].priceCents
      )[0] || [];
    }
    sets = Math.floor(units.length / n);
    if (p.repeat === false) sets = Math.min(sets, 1);
    sets = Math.min(sets, allowance);
    if (sets < 1) {
      // allowance is at least 1 here (checkAvailability passed), so units < n.
      const missing = Math.max(n - units.length, 1);
      return fail(CODES.NOT_QUALIFIED, `Add ${plural(missing, "more item")} to get ${name}`, { missing });
    }
    for (let s = 0; s < sets; s++) picked.push(units.slice(s * n, (s + 1) * n));
  } else if (bundle.type === "discount") {
    // Each group needs its minimum; a unit counts for one group only.
    const local = pool.map((l) => ({ ...l }));
    const perGroup = [];
    for (const g of groups) {
      const need = posNum(g.requiredQuantity) || posNum(g.minQuantity) || 1;
      const units = unitsFor(local, g, ctx);
      perGroup.push({ g, need, units });
      // Reserve what this group could use so the next group doesn't count it twice.
      const can = Math.floor(units.length / need) * need;
      for (const u of units.slice(0, can)) local.find((l) => l.cartId === u.cartId).remaining -= 1;
    }
    sets = Math.min(...perGroup.map((x) => Math.floor(x.units.length / x.need)));
    if (p.repeat === false) sets = Math.min(sets, 1);
    sets = Math.min(sets, allowance);
    if (!(sets >= 1)) {
      const lacking = perGroup.find((x) => x.units.length < x.need);
      const label = lacking && lacking.g.name ? ` from ${lacking.g.name}` : "";
      const missing = lacking ? lacking.need - lacking.units.length : 1;
      return fail(CODES.NOT_QUALIFIED, `Add ${plural(missing, "more item")}${label} to get ${name}`, { missing });
    }
    for (let s = 0; s < sets; s++) {
      picked.push(perGroup.flatMap((x) => x.units.slice(s * x.need, (s + 1) * x.need)));
    }
  } else {
    return fail(CODES.UNSUPPORTED_TYPE, "This offer isn't available");
  }

  const consumedUnits = picked.flat();
  const originalCents = consumedUnits.reduce((s, u) => s + u.priceCents, 0);
  const minSpend = posNum(bundle.conditions && bundle.conditions.minPurchaseValue);
  if (minSpend && originalCents < cents(minSpend)) {
    return fail(CODES.MIN_PURCHASE_NOT_MET, `Spend ${fmt(money(cents(minSpend) - originalCents))} more on eligible items to get ${name}`);
  }

  // Which units the discount is worked out on.
  const selected = new Set((p.discountVariantIds || []).map(idStr));
  const inBase = (u) => p.appliesTo !== "selected" || selected.has(u.variantId);
  let discountCents = 0;
  if (p.method === "fixed_price" && posNum(p.price)) {
    for (const set of picked) {
      const value = set.reduce((s, u) => s + u.priceCents, 0);
      discountCents += Math.max(0, value - cents(p.price));
    }
  } else if (p.method === "percent_off" && posNum(p.percentOff)) {
    const base = consumedUnits.filter(inBase).reduce((s, u) => s + u.priceCents, 0);
    discountCents = Math.round((base * Math.min(p.percentOff, 100)) / 100);
  } else if (p.method === "amount_off" && posNum(p.amountOff)) {
    const base = consumedUnits.filter(inBase).reduce((s, u) => s + u.priceCents, 0);
    discountCents = Math.min(base, cents(p.amountOff) * sets);
  }
  if (posNum(p.maxDiscountAmount)) discountCents = Math.min(discountCents, cents(p.maxDiscountAmount));
  if (discountCents <= 0) {
    return fail(CODES.NOT_QUALIFIED, "Your items are already cheaper than this offer");
  }

  // Group consumed units back into cart lines and split the discount.
  const byCart = new Map();
  for (const u of consumedUnits) {
    const row = byCart.get(u.cartId) || { cartId: u.cartId, variantId: u.variantId, quantity: 0, originalCents: 0, baseCents: 0 };
    row.quantity += 1;
    row.originalCents += u.priceCents;
    if (p.method === "fixed_price" || inBase(u)) row.baseCents += u.priceCents;
    byCart.set(u.cartId, row);
  }
  const rows = [...byCart.values()];
  const shares = allocate(discountCents, rows.map((r) => r.baseCents));
  return {
    ok: true,
    bundleId: idStr(bundle._id),
    sets,
    originalTotal: money(originalCents),
    discount: money(discountCents),
    consumed: rows.map((r, i) => ({
      cartId: r.cartId,
      variantId: r.variantId,
      quantity: r.quantity,
      originalTotal: money(r.originalCents),
      discount: money(shares[i]),
    })),
  };
}

/**
 * Apply every automatic offer to the regular (non-bundle) cart lines.
 * Greedy: the offer worth most is applied first, its units are used up, repeat.
 * A cart unit is never discounted by two offers.
 *
 * lines: [{ cartId, variantId, quantity }]
 * Returns { applied[], totalDiscount, lineDiscounts: Map<cartId, dollars>, nearMisses[] }
 */
function applyAutomaticBundles(bundles, lines, ctx = {}) {
  const pool = (lines || []).map((l) => ({
    cartId: idStr(l.cartId),
    variantId: idStr(l.variantId),
    remaining: Number(l.quantity) || 0,
  }));
  let candidates = (bundles || []).filter((b) => b && behaviourOf(b.type) === "automatic");
  const applied = [];
  for (;;) {
    let best = null;
    for (const b of candidates) {
      const r = evaluateAutomatic(b, pool, ctx);
      if (r.ok && (!best || r.discount > best.result.discount)) best = { bundle: b, result: r };
    }
    if (!best) break;
    for (const c of best.result.consumed) pool.find((l) => l.cartId === c.cartId).remaining -= c.quantity;
    applied.push({ bundle: best.bundle, ...best.result });
    candidates = candidates.filter((b) => b !== best.bundle);
  }
  // Offers the customer is close to (for "Add 1 more to get…" hints).
  const nearMisses = candidates
    .map((b) => ({ b, r: evaluateAutomatic(b, pool, ctx) }))
    .filter(({ r }) =>
      !r.ok &&
      ((r.code === CODES.NOT_QUALIFIED && isNum(r.missing) && r.missing <= 2) ||
        r.code === CODES.MIN_PURCHASE_NOT_MET))
    .map(({ b, r }) => ({ bundleId: idStr(b._id), code: r.code, reason: r.reason }));

  const lineDiscounts = new Map();
  for (const a of applied) {
    // Units with a $0 share stay "used" by the offer (see consumed) but get no line discount.
    for (const c of a.consumed) {
      if (c.discount > 0) lineDiscounts.set(c.cartId, round2((lineDiscounts.get(c.cartId) || 0) + c.discount));
    }
  }
  return {
    applied,
    totalDiscount: round2(applied.reduce((s, a) => s + a.discount, 0)),
    lineDiscounts,
    nearMisses,
  };
}

// ── purchase limits (requirement 10) ────────────────────────────────────────

/**
 * Check category purchase limits across the whole order: regular lines and the
 * products inside bundles count alike.
 *   mode "per_line"     each product's total quantity <= its category limit
 *                       (the website's current rule, now applied to bundles too)
 *   mode "per_category" all products of a category together <= the limit
 * lines: [{ variantId, quantity }] — quantity in variants (a 6-pack counts 1)
 */
function checkPurchaseLimits(lines, ctx = {}, mode = "per_line") {
  const totals = new Map();
  for (const l of lines || []) {
    const info = ctx.variants && ctx.variants.get(idStr(l.variantId));
    const limit = info && posNum(info.purchaseLimit);
    if (!limit) continue;
    const key = mode === "per_category" ? `c:${idStr(info.categoryId)}` : `v:${idStr(l.variantId)}`;
    const row = totals.get(key) || { quantity: 0, limit, name: info.name, variantId: idStr(l.variantId), categoryId: idStr(info.categoryId) };
    row.quantity += Number(l.quantity) || 0;
    totals.set(key, row);
  }
  const violations = [];
  for (const row of totals.values()) {
    if (row.quantity > row.limit) {
      violations.push({
        code: CODES.PURCHASE_LIMIT,
        variantId: mode === "per_line" ? row.variantId : undefined,
        categoryId: row.categoryId,
        limit: row.limit,
        quantity: row.quantity,
        reason: mode === "per_line"
          ? `${row.name}: limit of ${row.limit} per order, including bundles`
          : `Limit of ${row.limit} items from this category per order, including bundles`,
      });
    }
  }
  return violations;
}

// ── admin-side configuration rules ──────────────────────────────────────────

/**
 * Rules an admin must meet. Returns a list of messages (empty = fine).
 * forPublish adds what a live bundle needs (image, start date, prices).
 * ctx.variants (optional) lets it check a fixed price against today's prices.
 */
function validateConfig(bundle, { forPublish = false } = {}, ctx = {}) {
  const errors = [];
  const b = bundle || {};
  const p = b.pricing || {};
  const groups = b.groups || [];
  const hasTargets = (g) =>
    (g.items || []).length || (g.collectionIds || []).length || (g.subCollectionIds || []).length;

  if (!b.name || !String(b.name).trim()) errors.push("Bundle name is required");
  if (!M1_TYPES.includes(b.type)) errors.push("Choose a bundle type: Fixed, Mix & Match, Quantity or Discount");
  if (!groups.length) errors.push("Add the products for this bundle");

  if (b.type === "fixed") {
    const items = groups.flatMap((g) => g.items || []);
    const units = items.reduce((s, i) => s + (posNum(i.quantity) || 0), 0);
    if (items.some((i) => !posNum(i.quantity))) errors.push("Every product needs a quantity of at least 1");
    if (units < 2) errors.push("A fixed bundle needs at least 2 items");
    if (p.method !== "fixed_price" || !posNum(p.price)) errors.push("Set the bundle selling price");
    if (ctx.variants && posNum(p.price)) {
      const original = items.reduce((s, i) => {
        const info = ctx.variants.get(idStr(i.variantId));
        return s + (info ? cents(info.unitPrice) * (posNum(i.quantity) || 0) : 0);
      }, 0);
      if (original && cents(p.price) >= original) {
        errors.push(`Bundle price must be below the items' current total of ${fmt(money(original))}`);
      }
    }
  }

  if (b.type === "mix_match") {
    if (groups.length !== 1) errors.push("A Mix & Match bundle has one list of eligible products");
    const g = groups[0] || {};
    if (!hasTargets(g)) errors.push("Choose the eligible products or collections");
    if (!posNum(g.requiredQuantity) && !posNum(g.minQuantity)) {
      errors.push("Set how many items the customer picks (exact, or a minimum)");
    }
    if (posNum(g.minQuantity) && posNum(g.maxQuantity) && g.maxQuantity < g.minQuantity) {
      errors.push("Maximum items can't be less than the minimum");
    }
    if (p.method !== "fixed_price" || !posNum(p.price)) errors.push("Set the bundle price");
  }

  if (b.type === "quantity") {
    if (groups.length !== 1) errors.push("A Quantity bundle has one product or product group");
    const g = groups[0] || {};
    if (!hasTargets(g)) errors.push("Choose the product or product group");
    const n = posNum(g.requiredQuantity) || posNum(g.minQuantity);
    if (!n || n < 2) errors.push("Set the required quantity (2 or more)");
    if (posNum(g.maxQuantity) && n && g.maxQuantity < n) errors.push("Maximum quantity can't be less than the required quantity");
    if (!["fixed_price", "percent_off"].includes(p.method)) errors.push("Choose a set price or a percentage off");
    if (p.method === "fixed_price" && !posNum(p.price)) errors.push("Set the price for the qualifying quantity");
  }

  if (b.type === "discount") {
    groups.forEach((g, i) => {
      if (!hasTargets(g)) errors.push(`Group ${i + 1}: choose its eligible products`);
    });
    if (!["percent_off", "amount_off"].includes(p.method)) errors.push("Choose a percentage or a fixed amount off");
    if (p.appliesTo === "selected" && !(p.discountVariantIds || []).length) {
      errors.push("Choose which products get the discount");
    }
  }

  if (p.method === "percent_off" && !(posNum(p.percentOff) && p.percentOff <= 100)) {
    errors.push("Percentage off must be between 0 and 100");
  }
  if (p.method === "amount_off" && !posNum(p.amountOff)) errors.push("Set the amount off");
  if (p.maxDiscountAmount != null && !(isNum(p.maxDiscountAmount) && p.maxDiscountAmount >= 0)) {
    errors.push("Maximum discount must be a positive amount");
  }

  const l = b.limits || {};
  for (const [k, label] of [["maxPerCustomer", "Per-customer limit"], ["maxPerOrder", "Per-order limit"], ["maxTotalSales", "Total sales limit"]]) {
    if (l[k] != null && !(Number.isInteger(l[k]) && l[k] > 0)) errors.push(`${label} must be a whole number above 0`);
  }
  if (b.validFrom && b.validTill && new Date(b.validTill) <= new Date(b.validFrom)) {
    errors.push("End date must be after the start date");
  }
  if (forPublish) {
    if (!b.image) errors.push("Add a bundle image before publishing");
    if (!b.validFrom) errors.push("Set a start date before publishing");
  }
  return errors;
}

// ── customer-facing text ────────────────────────────────────────────────────

/** One-line description, e.g. "Choose any 6 for $50" or "Buy 3 for $60". */
function summaryText(bundle) {
  const p = bundle.pricing || {};
  const g = (bundle.groups || [])[0] || {};
  const n = posNum(g.requiredQuantity) || posNum(g.minQuantity);
  const off = p.method === "percent_off" && posNum(p.percentOff)
    ? `${p.percentOff}% off`
    : p.method === "amount_off" && posNum(p.amountOff)
      ? `${fmt(p.amountOff)} off`
      : null;
  switch (bundle.type) {
    case "fixed":
      return posNum(p.price) ? `Bundle price ${fmt(p.price)}` : "";
    case "mix_match": {
      const count = posNum(g.requiredQuantity)
        ? `any ${g.requiredQuantity}`
        : posNum(g.maxQuantity) ? `${g.minQuantity}–${g.maxQuantity}` : `${n} or more`;
      return posNum(p.price) ? `Choose ${count} for ${fmt(p.price)}` : `Choose ${count}`;
    }
    case "quantity": {
      const deal = p.method === "fixed_price" && posNum(p.price) ? `for ${fmt(p.price)}` : off ? `and get ${off}` : "";
      return `Buy ${n} ${deal}`.trim() + (p.repeat === false ? " (once per order)" : "");
    }
    case "discount": {
      const parts = (bundle.groups || []).map((x) => {
        const q = posNum(x.requiredQuantity) || posNum(x.minQuantity) || 1;
        return x.name ? `${q} ${x.name}` : `${q}`;
      });
      return `Buy ${parts.join(" + ")}${off ? ` and get ${off}` : ""}`;
    }
    default:
      return "";
  }
}

module.exports = {
  CODES,
  M1_TYPES,
  behaviourOf,
  effectiveStatus,
  checkAvailability,
  remainingAllowance,
  groupBounds,
  isEligible,
  resolveSelection,
  checkComponentStock,
  priceComponents,
  evaluatePackaged,
  previewBundle,
  eligibleOptions,
  evaluateAutomatic,
  applyAutomaticBundles,
  checkPurchaseLimits,
  validateConfig,
  summaryText,
  allocate,
  round2,
};
