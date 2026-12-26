import { Router } from "express";
import { GATE_ITEM_TYPES, GATE_PURPOSES, Inward } from "../models/Inward.js";
import { inwardEvents, recordPlantEvents } from "../services/plantEvents.js";

const router = Router();

function num(v) {
  const n = Number(String(v ?? "").replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : 0;
}

function has(v) {
  return String(v ?? "").trim() !== "" && String(v).trim() !== "-";
}

/**
 * Stage follows the Cattle Feed gate flow, adapted to the distillery:
 * Inward Gate → Weighbridge (1st weigh saved) → QC (grain unload, net known) → Completed.
 * Load / FG / Other trips complete once net weight is known.
 */
function deriveStage(row) {
  const weighed = has(row.grossWeight) && has(row.tareWeight);
  if (weighed) {
    const needsQc = (row.purpose || "Unload") !== "Load" && (row.itemType || "RM") === "RM";
    // Same rule as the QC page: a status, or any QC reading, means QC is done.
    const qcDone = [row.qcStatus, row.moisturePct, row.starchPct, row.fmPct, row.foreignMatterPct, row.brokenSeedPct].some(has);
    if (!needsQc || qcDone) return "Completed";
    return "QC";
  }
  if (has(row.grossWeight) || has(row.tareWeight)) return "Weighbridge";
  return "Inward Gate";
}

function withDerived(body = {}) {
  const gross = num(body.grossWeight);
  const tare = num(body.tareWeight);
  const net =
    has(body.grossWeight) && has(body.tareWeight)
      ? String(Math.round(Math.max(gross - tare, 0) * 1000) / 1000)
      : body.grossWeight || body.tareWeight
        ? ""
        : body.netWeight || "";
  const next = { ...body, netWeight: net };
  next.stage = deriveStage(next);
  return next;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function todayIso() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** "hh:mm AM" — the format DistillerTimePicker reads. */
function nowTime() {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(new Date());
}

function isIsoDate(v) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
}

async function nextEntryNumber(year) {
  const prefix = `IN-${year}-`;
  const latest = await Inward.findOne({ entryNumber: { $regex: `^${prefix}` } })
    .sort({ entryNumber: -1 })
    .select({ entryNumber: 1 })
    .lean();
  let next = 1;
  if (latest?.entryNumber) {
    const parsed = Number.parseInt(latest.entryNumber.slice(prefix.length), 10);
    if (Number.isFinite(parsed)) next = parsed + 1;
  }
  return `${prefix}${String(next).padStart(4, "0")}`;
}

async function nextSequenceForDate(date) {
  const count = await Inward.countDocuments({ date, entryNumber: { $gt: "" } });
  return `SEQ-${pad2(count + 1)}`;
}

async function nextSlot(date) {
  const iso = isIsoDate(date) ? date : todayIso();
  const [entryNumber, sequenceNumber] = await Promise.all([
    nextEntryNumber(iso.slice(0, 4)),
    nextSequenceForDate(iso),
  ]);
  return { isoDate: iso, time: nowTime(), entryNumber, sequenceNumber };
}

/** QC token, same pattern as the Weightbridge page: TKN-YYMMDD-NNN. */
async function nextTokenId(date) {
  const prefix = `TKN-${String(date || todayIso()).replace(/-/g, "").slice(2)}-`;
  const rows = await Inward.find({ tokenId: { $regex: `^${prefix}` } }).select({ tokenId: 1 }).lean();
  const used = rows.map((r) => Number(String(r.tokenId).slice(prefix.length))).filter(Number.isFinite);
  return `${prefix}${String((used.length ? Math.max(...used) : 0) + 1).padStart(3, "0")}`;
}

/** Load: empty (tare) first, then loaded (gross). Unload / Other: loaded first, then empty. */
function resolveWeighMode(row) {
  if (row.purpose === "Load") return has(row.tareWeight) ? "loaded" : "empty";
  return has(row.grossWeight) ? "empty" : "loaded";
}

/** GET /api/inward?date=&q= */
router.get("/", async (req, res) => {
  try {
    const filter = {};
    if (req.query.date) filter.date = String(req.query.date);
    if (req.query.q) {
      const q = String(req.query.q).trim();
      filter.$or = [
        { vehicleNo: new RegExp(q, "i") },
        { supplier: new RegExp(q, "i") },
        { grainType: new RegExp(q, "i") },
        { tokenId: new RegExp(q, "i") },
        { grnNo: new RegExp(q, "i") },
        { batchNo: new RegExp(q, "i") },
        { entryNumber: new RegExp(q, "i") },
        { driverName: new RegExp(q, "i") },
      ];
    }
    const rows = await Inward.find(filter).sort({ date: -1, createdAt: -1 }).lean();
    res.json({ success: true, rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** GET /api/inward/next-slot?date= → auto entry number + sequence for the register form */
router.get("/next-slot", async (req, res) => {
  try {
    res.json({ success: true, ...(await nextSlot(String(req.query.date || ""))) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** GET /api/inward/gate?date=YYYY-MM-DD|all&page=&pageSize= → Gate Inward register */
router.get("/gate", async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 10));
    const date = String(req.query.date || "all");
    const dayFilter = date !== "all" && isIsoDate(date) ? { date } : {};
    const filter = { ...dayFilter };
    const q = String(req.query.q || "").trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (q) {
      const rx = new RegExp(q, "i");
      filter.$or = [
        { vehicleNo: rx }, { entryNumber: rx }, { driverName: rx },
        { supplier: rx }, { grainType: rx }, { tokenId: rx },
      ];
    }

    // Stage is derived, not stored reliably on older rows, so filter by stage in memory.
    const stageWanted = String(req.query.stage || "").trim();
    const listQuery = Inward.find(filter).sort({ date: -1, sequenceNumber: 1, createdAt: 1 });
    const [total, rows, dayRows, days] = await Promise.all([
      stageWanted ? Promise.resolve(0) : Inward.countDocuments(filter),
      stageWanted ? listQuery.lean() : listQuery.skip((page - 1) * pageSize).limit(pageSize).lean(),
      Inward.find(dayFilter)
        .select({
          netWeight: 1,
          grossWeight: 1, tareWeight: 1, qcStatus: 1, purpose: 1, itemType: 1,
          moisturePct: 1, starchPct: 1, fmPct: 1, foreignMatterPct: 1, brokenSeedPct: 1,
        })
        .lean(),
      Inward.aggregate([
        { $match: { date: { $gt: "" } } },
        { $group: { _id: "$date", count: { $sum: 1 } } },
        { $sort: { _id: -1 } },
        { $limit: 30 },
      ]),
    ]);
    // Derive on read so entries saved before Gate Inward existed still show the right stage.
    const byStage = { "Inward Gate": 0, Weighbridge: 0, QC: 0, Completed: 0 };
    let netMt = 0;
    for (const r of dayRows) {
      const st = deriveStage(r);
      byStage[st] = (byStage[st] || 0) + 1;
      if (has(r.grossWeight) && has(r.tareWeight)) netMt += num(r.grossWeight) - num(r.tareWeight);
    }
    const completed = byStage.Completed;
    let derived = rows.map((r) => ({ ...r, stage: deriveStage(r) }));
    let listTotal = total;
    if (stageWanted) {
      derived = derived.filter((r) => r.stage === stageWanted);
      listTotal = derived.length;
      derived = derived.slice((page - 1) * pageSize, page * pageSize);
    }
    const pageRows = derived;
    res.json({
      success: true,
      entries: pageRows,
      page,
      pageSize,
      total: listTotal,
      stats: {
        total: dayRows.length,
        completed,
        pending: dayRows.length - completed,
        byStage,
        netMt: Math.round(netMt * 1000) / 1000,
      },
      availableDays: days.map((d) => ({ date: d._id, count: d.count })),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** POST /api/inward/gate → register vehicle (entry number + sequence assigned here) */
router.post("/gate", async (req, res) => {
  try {
    const b = req.body || {};
    const date = isIsoDate(b.date) ? b.date : todayIso();
    const purpose = GATE_PURPOSES.includes(b.purpose) ? b.purpose : "Unload";
    const itemType = GATE_ITEM_TYPES.includes(b.itemType) ? b.itemType : "RM";
    const vehicleNo = String(b.vehicleNo || "").trim().toUpperCase();
    const driverName = String(b.driverName || "").trim();
    const driverMobile = String(b.driverMobile || "").trim();
    if (!vehicleNo) return res.status(400).json({ success: false, message: "Enter vehicle number." });
    if (!driverName) return res.status(400).json({ success: false, message: "Enter driver name." });
    if (!driverMobile) return res.status(400).json({ success: false, message: "Enter driver mobile." });

    // Retry if two gates register at the same moment and collide on the entry number.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const slot = await nextSlot(date);
      try {
        const row = await Inward.create(
          withDerived({
            date,
            time: String(b.time || "").trim() || slot.time,
            entryNumber: slot.entryNumber,
            sequenceNumber: slot.sequenceNumber,
            purpose,
            itemType,
            vehicleNo,
            driverName,
            driverMobile,
            supplier: String(b.supplier || "").trim(),
            grainType: String(b.grainType || "").trim(),
            siloId: String(b.siloId || "").trim(),
          })
        );
        await recordPlantEvents(inwardEvents(null, row.toObject()));
        return res.status(201).json({ success: true, row });
      } catch (err) {
        if (err?.code !== 11000) throw err;
      }
    }
    res.status(409).json({ success: false, message: "Entry number busy — try again." });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

/** POST /api/inward/:id/weighbridge { scaleReading } → saves the next weigh (empty or loaded) */
router.post("/:id/weighbridge", async (req, res) => {
  try {
    const before = await Inward.findById(req.params.id).lean();
    if (!before) return res.status(404).json({ success: false, message: "Not found" });
    if (has(before.grossWeight) && has(before.tareWeight)) {
      return res.status(409).json({ success: false, message: "Both weights are already saved." });
    }
    const reading = num(req.body?.scaleReading);
    if (!(reading > 0)) {
      return res.status(400).json({ success: false, message: "Enter the scale weight." });
    }
    const mode = resolveWeighMode(before);
    if (mode === "empty" && has(before.grossWeight) && reading > num(before.grossWeight)) {
      return res.status(400).json({ success: false, message: "Empty weight cannot be more than loaded weight." });
    }
    if (mode === "loaded" && has(before.tareWeight) && reading < num(before.tareWeight)) {
      return res.status(400).json({ success: false, message: "Loaded weight cannot be less than empty weight." });
    }
    const field = mode === "empty" ? "tareWeight" : "grossWeight";
    const next = withDerived({
      ...before,
      [field]: String(Math.round(reading * 1000) / 1000),
      [mode === "empty" ? "tareAt" : "grossAt"]: new Date(),
    });
    if (has(next.grossWeight) && has(next.tareWeight) && !has(next.tokenId)) {
      next.tokenId = await nextTokenId(next.date);
    }
    delete next._id;
    delete next.__v;
    delete next.createdAt;
    delete next.updatedAt;
    const row = await Inward.findByIdAndUpdate(
      req.params.id,
      next,
      { new: true, runValidators: true }
    ).lean();
    await recordPlantEvents(inwardEvents(before, row));
    res.json({ success: true, row, mode });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

/** GET /api/inward/:id */
router.get("/:id", async (req, res) => {
  try {
    const row = await Inward.findById(req.params.id).lean();
    if (!row) return res.status(404).json({ success: false, message: "Not found" });
    res.json({ success: true, row });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** POST /api/inward */
router.post("/", async (req, res) => {
  try {
    const row = await Inward.create(withDerived(req.body || {}));
    await recordPlantEvents(inwardEvents(null, row.toObject()));
    res.status(201).json({ success: true, row });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

/** PUT /api/inward/:id */
router.put("/:id", async (req, res) => {
  try {
    const before = await Inward.findById(req.params.id).lean();
    const row = await Inward.findByIdAndUpdate(
      req.params.id,
      withDerived(req.body || {}),
      { new: true, runValidators: true }
    ).lean();
    if (!row) return res.status(404).json({ success: false, message: "Not found" });
    await recordPlantEvents(inwardEvents(before, row));
    res.json({ success: true, row });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

/** DELETE /api/inward/:id */
router.delete("/:id", async (req, res) => {
  try {
    const row = await Inward.findByIdAndDelete(req.params.id).lean();
    if (!row) return res.status(404).json({ success: false, message: "Not found" });
    res.json({ success: true, row });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

export default router;
