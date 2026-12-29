const mongoose = require("mongoose");
const slugify = require("slugify");

const Schema = mongoose.Schema;
const ObjectId = Schema.Types.ObjectId;

/*
 * Bundles module (Milestone 1, built to extend for Milestone 2).
 *
 * Every bundle type is the same shape: one or more selection GROUPS plus a
 * PRICING rule. Milestone 1 types are presets of that shape:
 *
 *   fixed      one group, exact items + quantities, one bundle price   (packaged)
 *   mix_match  one group, customer picks N eligible items              (packaged)
 *   quantity   one group, buy N units -> set price or % off            (automatic)
 *   discount   one or more groups, qualifying combination -> discount  (automatic)
 *
 * "packaged" bundles are added to the cart as one grouped item.
 * "automatic" bundles apply in the cart when regular items qualify.
 *
 * Milestone 2 adds types (build_your_own = several groups, tiered = pricing.tiers,
 * bxgy = a reward group, spend, gift) without changing this structure.
 * All pricing rules live in lib/bundle.engine.js, shared by every service.
 */

const BUNDLE_TYPES = ["fixed", "mix_match", "quantity", "discount"];
// Reserved for Milestone 2; the engine refuses them until implemented.
const FUTURE_TYPES = ["build_your_own", "tiered", "bxgy", "spend", "gift"];

const groupItemSchema = new Schema(
  {
    variantId: { type: ObjectId, ref: "Variant", required: true },
    productId: { type: ObjectId, ref: "Product" },
    // fixed: units of this variant in one bundle.
    quantity: { type: Number, default: 1, min: 1 },
    // mix_match / quantity: most of this variant allowed in one bundle (null = no cap).
    maxQuantity: { type: Number, default: null },
  },
  { _id: false }
);

const groupSchema = new Schema(
  {
    key: { type: String, default: "main" },
    name: { type: String, default: "" },
    items: { type: [groupItemSchema], default: [] },
    // Eligible by catalogue collection as well as (or instead of) listed items.
    collectionIds: [{ type: ObjectId, ref: "Category" }],
    subCollectionIds: [{ type: ObjectId, ref: "SubCollection" }],
    // Exact quantity required; when set it wins over min/max.
    requiredQuantity: { type: Number, default: null },
    minQuantity: { type: Number, default: null },
    maxQuantity: { type: Number, default: null },
    // Same variant may be picked more than once (mix_match).
    allowRepeat: { type: Boolean, default: true },
    // quantity bundles: units of different variants may count together.
    allowMix: { type: Boolean, default: true },
  },
  { _id: false }
);

const bundleSchema = new Schema(
  {
    bundleCode: { type: String, unique: true, index: true }, // GB-BND-000001
    name: { type: String, required: true, trim: true },
    slug: { type: String, unique: true, index: true },
    description: { type: String, default: "" },
    image: { type: String, default: "" }, // required to publish (checked by the engine)
    images: { type: [String], default: [] },

    type: { type: String, enum: [...BUNDLE_TYPES, ...FUTURE_TYPES], required: true },

    // Stored intent. "scheduled" and "expired" are also worked out from the
    // dates at read time (engine.effectiveStatus), so they never go stale.
    status: {
      type: String,
      enum: ["draft", "scheduled", "active", "paused", "expired"],
      default: "draft",
      index: true,
    },
    validFrom: { type: Date, default: null },
    validTill: { type: Date, default: null },

    groups: { type: [groupSchema], default: [] },

    pricing: {
      // fixed_price: one price per bundle (fixed, mix_match) or per qualifying set (quantity).
      // percent_off / amount_off: off the qualifying items' current prices.
      method: {
        type: String,
        enum: ["fixed_price", "percent_off", "amount_off"],
        default: "fixed_price",
      },
      price: { type: Number, default: null },
      percentOff: { type: Number, default: null },
      amountOff: { type: Number, default: null },
      maxDiscountAmount: { type: Number, default: null },
      // quantity / discount: offer repeats for every qualifying set, or once per order.
      repeat: { type: Boolean, default: true },
      // discount: give the discount on all qualifying items, or only on these variants.
      appliesTo: { type: String, enum: ["all_qualifying", "selected"], default: "all_qualifying" },
      discountVariantIds: [{ type: ObjectId, ref: "Variant" }],
      // Milestone 2 (tiered): [{ quantity, price }]
      tiers: { type: [{ quantity: Number, price: Number, _id: false }], default: [] },
    },

    conditions: {
      // discount: qualifying items must add up to at least this much.
      minPurchaseValue: { type: Number, default: null },
    },

    limits: {
      maxPerCustomer: { type: Number, default: null }, // bundle units (or sets) per customer, all time
      maxPerOrder: { type: Number, default: null },
      maxTotalSales: { type: Number, default: null },
      currentTotalSales: { type: Number, default: 0 },
    },

    // Fulfilment locations. Empty = every store.
    availability: {
      storeIds: [{ type: ObjectId, ref: "Store" }],
    },

    display: {
      placements: {
        type: [String],
        enum: ["home", "bundles_page", "category", "product"],
        default: ["bundles_page"],
      },
      categoryIds: [{ type: ObjectId, ref: "Category" }], // shown on these category pages
      productIds: [{ type: ObjectId, ref: "Product" }], // shown on these product pages
      badgeText: { type: String, default: "" },
      sortOrder: { type: Number, default: 0 },
      seoTitle: { type: String, default: "" },
      seoDescription: { type: String, default: "" },
    },

    // Default: no promotional coupon on top of a bundle (requirement 8.3).
    allowCoupons: { type: Boolean, default: false },

    createdBy: { type: ObjectId, ref: "Admin" },
    updatedBy: { type: ObjectId, ref: "Admin" },
    isDeleted: { type: Boolean, default: false, index: true },
  },
  { timestamps: true }
);

bundleSchema.index({ status: 1, isDeleted: 1, validFrom: 1, validTill: 1 });
bundleSchema.index({ "display.placements": 1 });

bundleSchema.pre("validate", function (next) {
  if (!this.slug && this.name) {
    const base = slugify(this.name, { lower: true, strict: true }) || "bundle";
    // Short suffix keeps slugs unique when names repeat (e.g. duplicated bundles).
    this.slug = `${base}-${this._id.toString().slice(-6)}`;
  }
  next();
});

const Bundle = mongoose.model("Bundle", bundleSchema, "bundles");
Bundle.BUNDLE_TYPES = BUNDLE_TYPES;
Bundle.FUTURE_TYPES = FUTURE_TYPES;

module.exports = Bundle;
