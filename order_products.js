const mongoose = require("mongoose");

const ObjectId = mongoose.Schema.Types.ObjectId;

const OrderProductsSchema = new mongoose.Schema(
  {
    variant_id: {
      type: ObjectId,
      ref: "Variant",
      required: true,
    },
    order_id: {
      type: ObjectId,
      ref: "Order",
      required: true,
    },
    quantity: {
      type: Number,
      required: true,
      default: 1,
    },
    discount: {
      type: Number,
      required: false,
      default: 0,
    },
    delivered_time: {
      type: Date,
      required: false,
    },
    cancel_date: {
      type: Date,
      required: false,
    },
    return_date: {
      type: Date,
      required: false,
    },
    product_rating: {
      type: Number,
      required: false,
    },
    product_review: {
      type: String,
      required: false,
    },
    review_by: {
      type: ObjectId,
      required: false,
      ref: "User",
    },
    reviewed_at: {
      type: Date,
      required: false,
    },
    // Bundles: snapshot at purchase time. Later bundle edits never change it.
    bundle: {
      type: new mongoose.Schema(
        {
          bundleId: { type: ObjectId, ref: "Bundle" },
          bundleCode: String,
          name: String,
          type: String,
          lineKey: String, // packaged bundles; null for automatic offers
          bundleQuantity: Number, // bundles (or qualifying sets) this line belongs to
          perBundleQuantity: Number,
          unitOriginalPrice: Number, // price per unit before the bundle
          originalTotal: Number,
          allocatedTotal: Number, // this line's share of the bundle price
          discount: Number, // originalTotal - allocatedTotal
        },
        { _id: false }
      ),
      default: null,
    },
    status: {
      type: String,
      enum: ["active", "inactive"],
      default: "active",
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model(
  "OrderProduct",
  OrderProductsSchema,
  "order_products"
);
