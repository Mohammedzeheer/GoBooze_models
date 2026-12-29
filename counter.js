const mongoose = require("mongoose");

/*
 * Named sequences for human-readable ids, e.g. GB-BND-000001.
 * nextSequence is atomic, so two admins saving at once never get the same number.
 */
const counterSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true }, // sequence name, e.g. "bundle"
    seq: { type: Number, default: 0 },
  },
  { versionKey: false }
);

counterSchema.statics.nextSequence = async function (name) {
  const doc = await this.findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return doc.seq;
};

/** e.g. formatCode("GB-BND-", 1) -> "GB-BND-000001" */
counterSchema.statics.formatCode = function (prefix, seq, width = 6) {
  return `${prefix}${String(seq).padStart(width, "0")}`;
};

module.exports = mongoose.model("Counter", counterSchema, "counters");
