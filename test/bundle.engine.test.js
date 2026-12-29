/*
 * Bundle engine tests. Run: node test/bundle.engine.test.js
 * Examples follow the Bundles Module requirements document.
 */
const assert = require("assert");
const E = require("../lib/bundle.engine");

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    failures.push(`✗ ${name}\n    ${err.message}`);
  }
}

// ── catalogue fixture ────────────────────────────────────────────────────────
const STORE = "store1";
const BEER = "cat-beer";
const SPIRITS = "cat-spirits";
const MIXERS = "cat-mixers";
const v = (id, unitPrice, extra = {}) => [
  id,
  {
    variantId: id,
    productId: `p-${id}`,
    name: id,
    unitPrice,
    packSize: 1,
    categoryId: BEER,
    subCategoryId: null,
    purchaseLimit: null,
    active: true,
    ...extra,
  },
];
function ctx(over = {}) {
  const variants = new Map([
    v("beerA", 25),
    v("whiskyB", 45, { categoryId: SPIRITS }),
    v("mixerC", 5, { categoryId: MIXERS }),
    v("whisky", 60, { categoryId: SPIRITS }),
    v("mixer1", 10, { categoryId: MIXERS }),
    v("mixer2", 10, { categoryId: MIXERS }),
    v("b1", 10),
    v("b2", 9),
    v("b3", 8),
    v("sixpack", 20, { packSize: 6 }),
    v("limited", 30, { purchaseLimit: 3 }),
    v("limited2", 30, { purchaseLimit: 3 }),
  ]);
  const stock = new Map([...variants.values()].map((i) => [i.productId, 100]));
  return { variants, stock, storeId: STORE, now: new Date("2026-12-29T03:00:00Z"), usage: new Map(), ...over };
}
const base = (over) => ({
  _id: "bnd1",
  name: "Test bundle",
  status: "active",
  validFrom: new Date("2026-12-01"),
  validTill: null,
  availability: { storeIds: [] },
  limits: {},
  display: {},
  ...over,
});

// ── 5.1 Fixed bundle ─────────────────────────────────────────────────────────
const fixed = base({
  type: "fixed",
  groups: [{ key: "main", items: [{ variantId: "beerA", quantity: 1 }, { variantId: "whiskyB", quantity: 1 }, { variantId: "mixerC", quantity: 2 }] }],
  pricing: { method: "fixed_price", price: 69 },
});

test("fixed: $80 of items for $69 saves $11 (doc 5.1)", () => {
  const r = E.evaluatePackaged(fixed, { quantity: 1 }, ctx());
  assert.ok(r.ok, r.reason);
  assert.deepStrictEqual(r.pricing.perBundle, { original: 80, price: 69, savings: 11 });
});

test("fixed: bundle price split across products adds up exactly", () => {
  const r = E.evaluatePackaged(fixed, { quantity: 3 }, ctx());
  const sum = r.pricing.lines.reduce((s, l) => s + l.allocatedTotal, 0);
  assert.strictEqual(Math.round(sum * 100), 69 * 3 * 100);
  assert.strictEqual(r.pricing.lines.find((l) => l.variantId === "mixerC").quantity, 6);
});

test("fixed: selection from the customer is ignored", () => {
  const r = E.evaluatePackaged(fixed, { quantity: 1, selection: [{ variantId: "b1", quantity: 9 }] }, ctx());
  assert.ok(r.ok);
  assert.strictEqual(r.components.length, 3);
});

test("fixed: one product out of stock makes the bundle unavailable (doc 5.1)", () => {
  const c = ctx();
  c.stock.set("p-whiskyB", 0);
  const r = E.evaluatePackaged(fixed, { quantity: 1 }, c);
  assert.strictEqual(r.code, E.CODES.OUT_OF_STOCK);
});

test("fixed: stock counts pack size and other cart lines", () => {
  const pack = base({ type: "fixed", groups: [{ items: [{ variantId: "sixpack", quantity: 2 }] }], pricing: { method: "fixed_price", price: 30 } });
  const c = ctx();
  c.stock.set("p-sixpack", 12);
  assert.ok(E.evaluatePackaged(pack, { quantity: 1 }, c).ok); // 2 x 6 = 12 units
  c.reservedUnits = new Map([["p-sixpack", 1]]);
  assert.strictEqual(E.evaluatePackaged(pack, { quantity: 1 }, c).code, E.CODES.OUT_OF_STOCK);
});

test("fixed: price above today's item total is capped (customer never pays more)", () => {
  const dear = { ...fixed, pricing: { method: "fixed_price", price: 95 } };
  const r = E.evaluatePackaged(dear, { quantity: 1 }, ctx());
  assert.strictEqual(r.pricing.perBundle.price, 80);
  assert.strictEqual(r.pricing.priceCappedAtOriginal, true);
});

test("availability: store, dates, pause, draft", () => {
  const c = ctx();
  assert.strictEqual(E.evaluatePackaged({ ...fixed, availability: { storeIds: ["other"] } }, {}, c).code, E.CODES.NOT_AT_STORE);
  assert.strictEqual(E.evaluatePackaged({ ...fixed, validTill: new Date("2026-12-20") }, {}, c).code, E.CODES.BUNDLE_EXPIRED);
  assert.strictEqual(E.evaluatePackaged({ ...fixed, validFrom: new Date("2027-01-05") }, {}, c).code, E.CODES.BUNDLE_NOT_STARTED);
  assert.strictEqual(E.evaluatePackaged({ ...fixed, status: "paused" }, {}, c).code, E.CODES.BUNDLE_INACTIVE);
  assert.strictEqual(E.evaluatePackaged({ ...fixed, status: "draft" }, {}, c).code, E.CODES.BUNDLE_INACTIVE);
  assert.strictEqual(E.evaluatePackaged({ ...fixed, isDeleted: true }, {}, c).code, E.CODES.BUNDLE_INACTIVE);
});

test("effectiveStatus works out scheduled and expired from dates", () => {
  const now = new Date("2026-12-29");
  assert.strictEqual(E.effectiveStatus({ status: "active", validFrom: new Date("2027-01-01") }, now), "scheduled");
  assert.strictEqual(E.effectiveStatus({ status: "active", validTill: new Date("2026-12-01") }, now), "expired");
  assert.strictEqual(E.effectiveStatus({ status: "active", validFrom: new Date("2026-12-01") }, now), "active");
  assert.strictEqual(E.effectiveStatus({ status: "paused", validTill: new Date("2026-12-01") }, now), "paused");
});

test("limits: per customer, per order, total sales", () => {
  const c = ctx();
  c.usage.set("bnd1", 2);
  const r = E.evaluatePackaged({ ...fixed, limits: { maxPerCustomer: 3 } }, { quantity: 2 }, c);
  assert.strictEqual(r.code, E.CODES.CUSTOMER_LIMIT_REACHED);
  assert.strictEqual(r.allowed, 1);
  assert.strictEqual(E.evaluatePackaged({ ...fixed, limits: { maxPerOrder: 2 } }, { quantity: 3 }, ctx()).code, E.CODES.ORDER_LIMIT_REACHED);
  const sold = E.evaluatePackaged({ ...fixed, limits: { maxTotalSales: 10, currentTotalSales: 10 } }, { quantity: 1 }, ctx());
  assert.strictEqual(sold.code, E.CODES.SOLD_OUT);
});

// ── 5.2 Mix & match ──────────────────────────────────────────────────────────
const mix = base({
  type: "mix_match",
  groups: [{ key: "main", items: [{ variantId: "b1" }, { variantId: "b2" }, { variantId: "b3", maxQuantity: 2 }], requiredQuantity: 6 }],
  pricing: { method: "fixed_price", price: 50 },
});
const pick = (...pairs) => pairs.map(([variantId, quantity]) => ({ variantId, quantity }));

test("mix & match: 2 + 3 + 1 = 6 for $50 (doc 5.2 example)", () => {
  const r = E.evaluatePackaged(mix, { selection: pick(["b1", 2], ["b2", 3], ["b3", 1]) }, ctx());
  assert.ok(r.ok, r.reason);
  assert.strictEqual(r.pricing.perBundle.price, 50);
  assert.strictEqual(r.pricing.perBundle.original, 55);
});

test("mix & match: too few is blocked with how many are missing", () => {
  const r = E.evaluatePackaged(mix, { selection: pick(["b1", 2], ["b2", 3]) }, ctx());
  assert.strictEqual(r.code, E.CODES.TOO_FEW_ITEMS);
  assert.strictEqual(r.reason, "Choose 1 more item");
});

test("mix & match: too many is blocked", () => {
  const r = E.evaluatePackaged(mix, { selection: pick(["b1", 4], ["b2", 3]) }, ctx());
  assert.strictEqual(r.code, E.CODES.TOO_MANY_ITEMS);
});

test("mix & match: product not in the list is refused", () => {
  const r = E.evaluatePackaged(mix, { selection: pick(["b1", 5], ["whisky", 1]) }, ctx());
  assert.strictEqual(r.code, E.CODES.ITEM_NOT_ELIGIBLE);
});

test("mix & match: per-product cap and no-repeat rule", () => {
  assert.strictEqual(E.evaluatePackaged(mix, { selection: pick(["b1", 3], ["b3", 3]) }, ctx()).code, E.CODES.ITEM_LIMIT);
  const once = { ...mix, groups: [{ ...mix.groups[0], allowRepeat: false, requiredQuantity: 2 }] };
  assert.strictEqual(E.evaluatePackaged(once, { selection: pick(["b1", 2]) }, ctx()).code, E.CODES.REPEAT_NOT_ALLOWED);
  assert.ok(E.evaluatePackaged(once, { selection: pick(["b1", 1], ["b2", 1]) }, ctx()).ok);
});

test("mix & match: eligibility by collection", () => {
  const byCat = { ...mix, groups: [{ key: "main", items: [], collectionIds: [MIXERS], requiredQuantity: 2 }], pricing: { method: "fixed_price", price: 15 } };
  assert.ok(E.evaluatePackaged(byCat, { selection: pick(["mixer1", 1], ["mixer2", 1]) }, ctx()).ok);
  assert.strictEqual(E.evaluatePackaged(byCat, { selection: pick(["mixer1", 1], ["b1", 1]) }, ctx()).code, E.CODES.ITEM_NOT_ELIGIBLE);
});

test("mix & match: out-of-stock pick is refused; options list shows what can be chosen", () => {
  const c = ctx();
  c.stock.set("p-b2", 0);
  assert.strictEqual(E.evaluatePackaged(mix, { selection: pick(["b1", 3], ["b2", 3]) }, c).code, E.CODES.OUT_OF_STOCK);
  const opts = E.eligibleOptions(mix, c);
  assert.strictEqual(opts.find((o) => o.variantId === "b2").available, false);
  assert.strictEqual(opts.find((o) => o.variantId === "b3").maxSelectable, 2);
  assert.strictEqual(opts.find((o) => o.variantId === "b1").maxSelectable, 6);
});

test("preview: fixed shows prices, mix & match shows its price", () => {
  const f = E.previewBundle(fixed, ctx());
  assert.strictEqual(f.available, true);
  assert.strictEqual(f.savings, 11);
  const m = E.previewBundle(mix, ctx());
  assert.strictEqual(m.price, 50);
  assert.strictEqual(m.summary, "Choose any 6 for $50");
});

// ── 5.3 Quantity bundle ──────────────────────────────────────────────────────
const qty = base({
  _id: "qty1",
  type: "quantity",
  groups: [{ key: "main", items: [{ variantId: "beerA" }], requiredQuantity: 3 }],
  pricing: { method: "fixed_price", price: 60, repeat: true },
});
const line = (cartId, variantId, quantity) => ({ cartId, variantId, quantity });

test("quantity: buy 3 of A ($25) for $60 saves $15 (doc 5.3)", () => {
  const r = E.applyAutomaticBundles([qty], [line("c1", "beerA", 3)], ctx());
  assert.strictEqual(r.totalDiscount, 15);
  assert.strictEqual(r.applied[0].sets, 1);
});

test("quantity: repeats — 6 units are two sets, $120 total (doc 5.3)", () => {
  const r = E.applyAutomaticBundles([qty], [line("c1", "beerA", 7)], ctx());
  assert.strictEqual(r.applied[0].sets, 2);
  assert.strictEqual(r.totalDiscount, 30); // 6 x $25 = $150 -> $120; 7th unit full price
  assert.strictEqual(r.applied[0].consumed[0].quantity, 6);
});

test("quantity: once per order when repeat is off", () => {
  const once = { ...qty, pricing: { ...qty.pricing, repeat: false } };
  assert.strictEqual(E.applyAutomaticBundles([once], [line("c1", "beerA", 6)], ctx()).totalDiscount, 15);
});

test("quantity: 10% off any 3 from a group, mixed", () => {
  const grp = { ...qty, groups: [{ items: [{ variantId: "b1" }, { variantId: "b2" }, { variantId: "b3" }], requiredQuantity: 3 }], pricing: { method: "percent_off", percentOff: 10 } };
  const r = E.applyAutomaticBundles([grp], [line("c1", "b1", 1), line("c2", "b2", 1), line("c3", "b3", 1)], ctx());
  assert.strictEqual(r.totalDiscount, 2.7); // 10% of $27
  const noMix = { ...grp, groups: [{ ...grp.groups[0], allowMix: false }] };
  assert.strictEqual(E.applyAutomaticBundles([noMix], [line("c1", "b1", 1), line("c2", "b2", 1), line("c3", "b3", 1)], ctx()).totalDiscount, 0);
});

test("quantity: near miss tells the customer how many more", () => {
  const r = E.applyAutomaticBundles([qty], [line("c1", "beerA", 2)], ctx());
  assert.strictEqual(r.totalDiscount, 0);
  assert.strictEqual(r.nearMisses[0].reason, "Add 1 more item to get Test bundle");
});

test("quantity: per-customer limit caps the sets", () => {
  const capped = { ...qty, limits: { maxPerCustomer: 3 } };
  const c = ctx();
  c.usage.set("qty1", 2);
  assert.strictEqual(E.applyAutomaticBundles([capped], [line("c1", "beerA", 9)], c).applied[0].sets, 1);
});

// ── 5.4 Discount bundle ──────────────────────────────────────────────────────
const disc = base({
  _id: "disc1",
  type: "discount",
  groups: [
    { key: "w", name: "whisky", items: [{ variantId: "whisky" }], minQuantity: 1 },
    { key: "m", name: "mixers", collectionIds: [MIXERS], minQuantity: 2 },
  ],
  pricing: { method: "percent_off", percentOff: 15, repeat: false },
});

test("discount: whisky $60 + 2 mixers $10 = $80, 15% off = $12, pay $68 (doc 5.4)", () => {
  const r = E.applyAutomaticBundles([disc], [line("c1", "whisky", 1), line("c2", "mixer1", 1), line("c3", "mixer2", 1)], ctx());
  assert.strictEqual(r.totalDiscount, 12);
  assert.strictEqual(r.applied[0].originalTotal, 80);
  assert.strictEqual(r.lineDiscounts.get("c1"), 9);
  assert.strictEqual(r.lineDiscounts.get("c2"), 1.5);
});

test("discount: missing a mixer is not qualified and says which group", () => {
  const r = E.applyAutomaticBundles([disc], [line("c1", "whisky", 1), line("c2", "mixer1", 1)], ctx());
  assert.strictEqual(r.totalDiscount, 0);
  assert.strictEqual(r.nearMisses[0].reason, "Add 1 more item from mixers to get Test bundle");
});

test("discount: max discount cap, minimum spend, selected products only", () => {
  const lines = [line("c1", "whisky", 1), line("c2", "mixer1", 2)];
  assert.strictEqual(E.applyAutomaticBundles([{ ...disc, pricing: { ...disc.pricing, maxDiscountAmount: 5 } }], lines, ctx()).totalDiscount, 5);
  const minSpend = { ...disc, conditions: { minPurchaseValue: 100 } };
  assert.strictEqual(E.applyAutomaticBundles([minSpend], lines, ctx()).nearMisses[0].code, E.CODES.MIN_PURCHASE_NOT_MET);
  const onlyWhisky = { ...disc, pricing: { ...disc.pricing, appliesTo: "selected", discountVariantIds: ["whisky"] } };
  const r = E.applyAutomaticBundles([onlyWhisky], lines, ctx());
  assert.strictEqual(r.totalDiscount, 9);
  assert.strictEqual(r.lineDiscounts.get("c2"), undefined);
});

test("discount: amount off per set, repeating", () => {
  const amt = { ...disc, pricing: { method: "amount_off", amountOff: 10, repeat: true } };
  const r = E.applyAutomaticBundles([amt], [line("c1", "whisky", 2), line("c2", "mixer1", 5)], ctx());
  assert.strictEqual(r.applied[0].sets, 2);
  assert.strictEqual(r.totalDiscount, 20);
});

test("automatic: best offer wins and a unit is never discounted twice", () => {
  const small = { ...qty, _id: "small", pricing: { method: "fixed_price", price: 70 } }; // saves $5
  const big = { ...qty, _id: "big", pricing: { method: "fixed_price", price: 60 } }; // saves $15
  const r = E.applyAutomaticBundles([small, big], [line("c1", "beerA", 3)], ctx());
  assert.strictEqual(r.applied.length, 1);
  assert.strictEqual(r.applied[0].bundleId, "big");
  assert.strictEqual(r.totalDiscount, 15);
});

test("automatic: packaged bundles are ignored, offers cheaper than items are skipped", () => {
  const r = E.applyAutomaticBundles([fixed, { ...qty, pricing: { method: "fixed_price", price: 90 } }], [line("c1", "beerA", 3)], ctx());
  assert.strictEqual(r.totalDiscount, 0);
});

// ── 10 Purchase limits ───────────────────────────────────────────────────────
test("purchase limit counts bundle products with regular items", () => {
  const lines = [{ variantId: "limited", quantity: 2 }, { variantId: "limited", quantity: 2 }];
  const v1 = E.checkPurchaseLimits(lines, ctx(), "per_line");
  assert.strictEqual(v1.length, 1);
  assert.strictEqual(v1[0].quantity, 4);
  assert.strictEqual(E.checkPurchaseLimits([{ variantId: "limited", quantity: 3 }], ctx()).length, 0);
});

test("purchase limit per category adds different products together", () => {
  const lines = [{ variantId: "limited", quantity: 2 }, { variantId: "limited2", quantity: 2 }];
  assert.strictEqual(E.checkPurchaseLimits(lines, ctx(), "per_line").length, 0);
  assert.strictEqual(E.checkPurchaseLimits(lines, ctx(), "per_category").length, 1);
});

// ── admin configuration rules ───────────────────────────────────────────────
test("config: a valid fixed bundle passes; publish needs image and start", () => {
  assert.deepStrictEqual(E.validateConfig(fixed), []);
  const errs = E.validateConfig({ ...fixed, validFrom: null }, { forPublish: true });
  assert.ok(errs.includes("Add a bundle image before publishing"));
  assert.ok(errs.includes("Set a start date before publishing"));
});

test("config: fixed price must be below today's item total", () => {
  const errs = E.validateConfig({ ...fixed, pricing: { method: "fixed_price", price: 80 } }, {}, ctx());
  assert.ok(errs.some((e) => e.startsWith("Bundle price must be below")));
});

test("config: type-specific rules", () => {
  assert.ok(E.validateConfig({ ...mix, groups: [{ items: [{ variantId: "b1" }] }] }).includes("Set how many items the customer picks (exact, or a minimum)"));
  assert.ok(E.validateConfig({ ...qty, groups: [{ items: [{ variantId: "beerA" }], requiredQuantity: 1 }] }).includes("Set the required quantity (2 or more)"));
  assert.ok(E.validateConfig({ ...disc, pricing: { method: "percent_off", percentOff: 150 } }).includes("Percentage off must be between 0 and 100"));
  assert.ok(E.validateConfig({ ...fixed, type: "tiered" }).length > 0);
  assert.ok(E.validateConfig({ ...fixed, limits: { maxPerCustomer: 1.5 } }).includes("Per-customer limit must be a whole number above 0"));
});

test("summary text for each type", () => {
  assert.strictEqual(E.summaryText(fixed), "Bundle price $69");
  assert.strictEqual(E.summaryText(qty), "Buy 3 for $60");
  assert.strictEqual(E.summaryText(disc), "Buy 1 whisky + 2 mixers and get 15% off");
});

test("allocate splits cents exactly", () => {
  const parts = E.allocate(1000, [1, 1, 1]);
  assert.strictEqual(parts.reduce((s, x) => s + x, 0), 1000);
  assert.deepStrictEqual(parts.slice().sort(), [333, 333, 334]);
});

// ── report ───────────────────────────────────────────────────────────────────
console.log(failures.join("\n"));
console.log(`${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
