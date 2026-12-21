const mongoose = require("mongoose");

const ObjectId = mongoose.Schema.Types.ObjectId;

const couponSchema = new mongoose.Schema(
  {
    coupan_name: {
      type: String,
      required: true,
      uppercase: true
    },
    description: {
      type: String,
      default: '',
    },
    validFrom: {
      type: Date,
      required: true
    },
    validTill: {
      type: Date,
      required: true
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      required: true
    },
    coupan_value: {
      type: Number,
      required: true
    },
    coupan_value_type: {
      type: String,
      required: true,
      default: "dollar",
      enum: ['dollar', 'percent']
    },
    coupan_users: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    }],
    status: {
      type: String,
      default: 'active',
      // draft/paused added for Coupons v2. Only "active" coupons can be used.
      enum: ['draft', 'active', 'paused', 'expired']
    },
    isDeleted: {
      type: Boolean,
      default: false
    },
    minimum_purchase_amount: {
      type: Number,
      required: false,
      default: 0
    },
    minimum_quantity_items: {
      type: Number,
      required: false,
      default: 0
    },
    purchase_requirement: {
      type: String,
      default: 'no_minimum_requirements',
      enum: ["no_minimum_requirements", "minimum_purchase_amount", "minimum_quantity_items"]
    },
    overrideProductDiscount: {
      type: Boolean,
      default: false,
    },
    // Which storefront the coupon can be redeemed on.
    // Coupons created before this field existed have no value and are
    // treated as "website" everywhere (queries use { $ne: "trade" }).
    platform: {
      type: String,
      default: "website",
      enum: ["website", "trade"],
      index: true,
    },

    // ================= COUPONS v2 =================
    // Every field below is optional. A coupon without them behaves exactly
    // as before: whole-order discount, no targeting, one use per customer.

    // "order": discount the whole cart (legacy behaviour).
    // "eligible_items": discount only the cart lines that match targetConditions.
    appliesTo: {
      type: String,
      enum: ["order", "eligible_items"],
      default: "order",
    },
    // Cap for percent coupons, in dollars. null = no cap.
    maxDiscountAmount: {
      type: Number,
      default: null,
    },

    // Same shape as BoostCampaign.targetConditions. Each group only applies
    // when enabled is true and it has at least one value.
    targetConditions: {
      // Line-level: which items the coupon applies to
      variants: {
        enabled: { type: Boolean, default: false },
        productIds: [{ type: ObjectId, ref: "Product" }], // all variants of these products
        variantIds: [{ type: ObjectId, ref: "Variant" }],
      },
      categories: {
        enabled: { type: Boolean, default: false },
        categoryIds: [{ type: ObjectId, ref: "Category" }],
        subCategoryIds: [{ type: ObjectId, ref: "SubCollection" }],
      },
      brands: {
        enabled: { type: Boolean, default: false },
        brandIds: [{ type: ObjectId, ref: "brands" }],
      },
      // Line-level: items that never get the coupon, even if they match above
      exclusions: {
        enabled: { type: Boolean, default: false },
        variantIds: [{ type: ObjectId, ref: "Variant" }],
        categoryIds: [{ type: ObjectId, ref: "Category" }],
        brandIds: [{ type: ObjectId, ref: "brands" }],
        excludeDiscountedItems: { type: Boolean, default: false }, // skip items already on sale
      },

      // Order-level: who / where / how much
      // Values match order.orderSource ("mobile" = app). Not "app".
      channels: {
        enabled: { type: Boolean, default: false },
        channelList: [{ type: String, enum: ["website", "mobile"] }],
      },
      // Customer tags (Tag model, user.tags) and named customers.
      // A customer qualifies if they match EITHER list.
      customers: {
        enabled: { type: Boolean, default: false },
        tagIds: [{ type: ObjectId, ref: "Tag" }],
        specificCustomers: [{ type: ObjectId, ref: "User" }],
        firstOrderOnly: { type: Boolean, default: false },
      },
      // Overrides the legacy minimum_* fields when enabled. Amounts in dollars,
      // counted on eligible items only when appliesTo = "eligible_items".
      orderCriteria: {
        enabled: { type: Boolean, default: false },
        minOrderValue: { type: Number, default: null },
        maxOrderValue: { type: Number, default: null },
        minQuantity: { type: Number, default: null }, // total units, not cart lines
      },
    },

    // Extra time rules on top of validFrom / validTill (Australia/Sydney time).
    schedule: {
      daysOfWeek: [{ type: Number, min: 0, max: 6 }], // 0 = Sunday. Empty = every day
      timeRestrictions: {
        enabled: { type: Boolean, default: false },
        startTime: String, // "18:00"
        endTime: String, // "22:00"
      },
    },

    limits: {
      maxUsesPerCustomer: { type: Number, default: 1 }, // null = unlimited
      maxTotalUses: { type: Number, default: null }, // null = unlimited
      currentTotalUses: { type: Number, default: 0 }, // incremented on payment success
      oneUsePerAddress: { type: Boolean, default: true }, // legacy address check
    },

    // Customer-facing display
    isPublic: { type: Boolean, default: false }, // show in the app/website coupon list
    badgeText: { type: String, default: "" }, // e.g. "20% OFF WHISKY"
  },
  {
    timestamps: true,
  }
);

couponSchema.index({ status: 1, isDeleted: 1, platform: 1, isPublic: 1 });

module.exports = mongoose.model("Coupon", couponSchema, "coupons");