const mongoose = require("mongoose");

/**
 * Trade (B2B) website settings — a single document (key: "trade").
 * Edited from the admin panel (Business → Trade Settings), read by:
 *   - the order service, to charge the delivery fee on trade orders
 *   - the trade website, to show the fee, free-delivery minimum and terms
 */
const tradeSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      default: "trade",
      unique: true,
      immutable: true,
    },

    // Delivery
    delivery_fee: {
      type: Number,
      default: 50,
      min: 0,
    },
    // Orders at or above this items total (before coupons) get free delivery
    free_delivery_min: {
      type: Number,
      default: 200,
      min: 0,
    },

    // Trade Terms page (/trade-terms on the trade website)
    terms_title: {
      type: String,
      default: "Trade Terms",
      trim: true,
    },
    terms_html: {
      type: String,
      default: "",
    },
    terms_updated_at: {
      type: Date,
    },

    updated_by: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Admin",
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("TradeSettings", tradeSettingsSchema, "trade_settings");
