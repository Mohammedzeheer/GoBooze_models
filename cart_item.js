const mongoose = require("mongoose");

const ObjectId = mongoose.Schema.Types.ObjectId;

const CartItemSchema = new mongoose.Schema(
  {
    variant_id: {
      type: ObjectId,
      ref: "Variant",
      required: true,
    },
    cart_id: {
      type: ObjectId,
      ref: "Cart",
      required: true,
    },
    quantity: {
      type: Number,
      required: true,
      default: 1,
    },
    // Bundles: set when this line is part of a packaged bundle (fixed / mix & match).
    // quantity above stays the total units of this variant (bundleQuantity x
    // perBundleQuantity), so stock checks and order flows keep working unchanged.
    bundle: {
      type: new mongoose.Schema(
        {
          bundleId: { type: ObjectId, ref: "Bundle", required: true },
          // Groups the lines of one bundle selection; same bundle with a
          // different mix & match selection gets a different lineKey.
          lineKey: { type: String, required: true },
          bundleQuantity: { type: Number, required: true, min: 1 },
          perBundleQuantity: { type: Number, required: true, min: 1 },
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

module.exports = mongoose.model("CartItem", CartItemSchema, "cart_items");
