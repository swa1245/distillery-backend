import mongoose from "mongoose";

/**
 * Grain inward receipt (gate → weighbridge → QC).
 * Gate Inward fields follow the Cattle Feed ERP gate register:
 * auto entry number (IN-YYYY-NNNN), daily sequence (SEQ-NN), purpose, item type, driver.
 */
export const GATE_PURPOSES = ["Unload", "Load", "Other"];
export const GATE_ITEM_TYPES = ["RM", "FG", "Other"];
export const GATE_STAGES = ["Inward Gate", "Weighbridge", "QC", "Completed"];

const inwardSchema = new mongoose.Schema(
  {
    date: { type: String, default: "" },
    time: { type: String, default: "" },
    entryNumber: { type: String, default: "" },
    sequenceNumber: { type: String, default: "" },
    purpose: { type: String, default: "Unload" },
    itemType: { type: String, default: "RM" },
    driverName: { type: String, default: "" },
    driverMobile: { type: String, default: "" },
    stage: { type: String, default: "Inward Gate" },
    grossAt: { type: Date, default: null },
    tareAt: { type: Date, default: null },
    vehicleNo: { type: String, default: "" },
    supplier: { type: String, default: "" },
    grainType: { type: String, default: "" },
    siloId: { type: String, default: "" },
    grossWeight: { type: String, default: "" },
    tareWeight: { type: String, default: "" },
    netWeight: { type: String, default: "" },
    moisturePct: { type: String, default: "" },
    starchPct: { type: String, default: "" },
    fmPct: { type: String, default: "" },
    foreignMatterPct: { type: String, default: "" },
    brokenSeedPct: { type: String, default: "" },
    qcStatus: { type: String, default: "" },
    batchNo: { type: String, default: "" },
    grnNo: { type: String, default: "" },
    chemistRemark: { type: String, default: "" },
    tokenId: { type: String, default: "" },
  },
  { timestamps: true }
);

inwardSchema.index({ date: 1 });
inwardSchema.index({ vehicleNo: 1 });
inwardSchema.index({ tokenId: 1 });
inwardSchema.index(
  { entryNumber: 1 },
  { unique: true, partialFilterExpression: { entryNumber: { $type: "string", $gt: "" } } }
);

export const Inward = mongoose.model("Inward", inwardSchema);
