import mongoose, { Schema, Document } from "mongoose";
import { Counter } from "./counter.model";
import { MODEL_NAMES } from "../@types/modelNames";

/**
 * A STOCK ADJUSTMENT IS A COUNT VARIANCE, NOT A TRANSACTION.
 * -------------------------------------------------------------------------
 * Nothing is bought, sold or settled: the shelf simply does not match the
 * book, and this document records the correction and who authorised it.
 *
 * It therefore writes NO `FinancialTransaction`. The ledger is a settlement
 * log - one row per settlement of a document with a counterparty - and an
 * adjustment settles nothing with anyone and moves no cash. The financial
 * record is the signed `totalValueChange` on the `StockLog` rows this
 * document produces, and shrinkage for a period is the sum of them over
 * `reason: "stock-adjustment"`. Recording a found-stock gain as `income`
 * (which this used to do) put it in the revenue column next to real sales.
 */

export const ADJUSTMENT_REASONS = [
  "shrinkage_lost",
  "damaged",
  "inventory_count",
  "found",
  "expired",
  "other",
] as const;

/**
 * DERIVED, never sent by the client - see the pre-validate hook. It used to
 * be input, which forced every line in one document to share a direction and
 * made `inventory_count` (a reason that goes both ways) unrepresentable.
 */
export const ADJUSTMENT_TYPES = ["increase", "decrease", "mixed"] as const;

export const ADJUSTMENT_STATUSES = [
  "draft",
  "pending_approval",
  "completed",
  "canceled",
] as const;

export type AdjustmentType = (typeof ADJUSTMENT_TYPES)[number];
export type AdjustmentReason = (typeof ADJUSTMENT_REASONS)[number];
export type AdjustmentStatus = (typeof ADJUSTMENT_STATUSES)[number];

export interface IAdjustmentItem {
  product: mongoose.Types.ObjectId;
  /**
   * SIGNED and non-zero: +5 found, -3 missing. One document may carry both,
   * because a physical count always produces variances in both directions
   * and splitting it in two hides the net result of that count.
   */
  quantity: number;
  /**
   * Per line, because with mixed signs a document-level reason is false for
   * half the lines: "damaged" cannot describe the line that went UP. The
   * document-level `reason` is the default applied to lines that omit it.
   */
  reason: AdjustmentReason;
  /**
   * The cost the units actually moved at, stamped when the adjustment is
   * APPROVED (see `unitCostAtRequest`).
   */
  unitCost: number;
  /**
   * What the same units were worth when the adjustment was SUBMITTED.
   *
   * Kept because the two can differ: WAC moves whenever a receipt lands, so
   * an adjustment created on Monday and approved on Friday writes off a
   * different amount than it was raised for. Inventory must leave at the
   * CURRENT average, so `unitCost` is re-stamped at approval - but silently
   * committing a number the approver never saw defeats the point of having
   * an approval step, so the submitted figure stays on the record and the
   * drift is reported.
   *
   * Same reasoning as `SupplierReturn.items[].inventoryValueAtShipment`.
   */
  unitCostAtRequest: number;
  /** quantity x unitCost, SIGNED. Negative when value leaves. */
  totalValue: number;
}

export interface IStockAdjustment extends Document {
  _id: mongoose.Types.ObjectId;
  adjustmentNumber: string;
  adjustmentType: AdjustmentType;
  reason: AdjustmentReason;
  status: AdjustmentStatus;
  items: IAdjustmentItem[];
  /** Signed NET value change. See the gross virtuals below. */
  totalAdjustmentValue: number;
  /** Signed net value at the costs in force when it was SUBMITTED. */
  estimatedTotalValue: number;
  notes?: string;
  adjustedBy: mongoose.Types.ObjectId; // The user who reported it
  approvedBy?: mongoose.Types.ObjectId; // The manager who approved the write-off
  approvedAt?: Date;
  createdAt: Date;
  updatedAt: Date;

  // --- virtuals ---
  totalIncreaseValue: number;
  totalDecreaseValue: number;
  valuationDrift: number;
}

const adjustmentItemSchema = new Schema<IAdjustmentItem>({
  product: {
    type: Schema.Types.ObjectId,
    ref: MODEL_NAMES.PRODUCT,
    required: true,
  },
  // No `min`: the sign carries the direction. Zero is rejected by the
  // validator and by the hook, since a line that changes nothing is noise.
  quantity: { type: Number, required: true },
  reason: { type: String, enum: ADJUSTMENT_REASONS, required: true },
  unitCost: { type: Number, required: true, min: 0 },
  unitCostAtRequest: { type: Number, required: true, min: 0 },
  totalValue: { type: Number, required: true },
});

const stockAdjustmentSchema = new Schema<IStockAdjustment>(
  {
    // `required` because the counter below is the only thing that writes it.
    // Without it a counter that came back empty produced a document with NO
    // number at all: the first one inserted happily (a unique index reads a
    // missing field as null), and the SECOND failed with E11000 in an
    // unrelated request. Required instead fails validation inside the
    // transaction, which rolls the whole adjustment back where it happened.
    adjustmentNumber: { type: String, required: true, unique: true },
    adjustmentType: {
      type: String,
      enum: ADJUSTMENT_TYPES,
      required: true,
    },
    // The default reason for lines that do not carry their own.
    reason: {
      type: String,
      enum: ADJUSTMENT_REASONS,
      required: true,
    },
    status: {
      type: String,
      enum: ADJUSTMENT_STATUSES,
      default: "draft",
    },
    items: [adjustmentItemSchema],
    totalAdjustmentValue: { type: Number, default: 0 },
    estimatedTotalValue: { type: Number, default: 0 },
    notes: { type: String },
    adjustedBy: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.USERS,
      required: true,
    },
    approvedBy: { type: Schema.Types.ObjectId, ref: MODEL_NAMES.USERS },
    approvedAt: { type: Date },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

/**
 * GROSS movement in each direction. The net figure alone reads as trivial on
 * a real count - 1,000 of stock missing and 950 found nets to 50 - so loss
 * tracking needs both sides, not the difference.
 */
stockAdjustmentSchema.virtual("totalIncreaseValue").get(function () {
  return Number(
    (this.items || [])
      .filter((i) => i.quantity > 0)
      .reduce((sum, i) => sum + (i.totalValue || 0), 0)
      .toFixed(2),
  );
});

stockAdjustmentSchema.virtual("totalDecreaseValue").get(function () {
  return Number(
    (this.items || [])
      .filter((i) => i.quantity < 0)
      .reduce((sum, i) => sum + (i.totalValue || 0), 0)
      .toFixed(2),
  );
});

/**
 * How far the valuation moved between submission and approval, because WAC
 * moved underneath it. Zero on everything approved at the cost it was raised
 * at; non-zero is what an approver should be shown.
 */
stockAdjustmentSchema.virtual("valuationDrift").get(function () {
  return Number(
    (
      (this.totalAdjustmentValue || 0) - (this.estimatedTotalValue || 0)
    ).toFixed(2),
  );
});

// "Which pending adjustments have a claim on this product's shelf?" - see
// stockHolds.service.
stockAdjustmentSchema.index({ status: 1, "items.product": 1 });

stockAdjustmentSchema.pre("validate", async function () {
  // 1. Generate the ADJ- number using the transaction session trick
  if (this.isNew) {
    const currentYear = new Date().getFullYear();
    const counterName = `adjustmentNumber_${currentYear}`;

    const session = this.$session();

    const counter = await Counter.findByIdAndUpdate(
      counterName,
      { $inc: { seq: 1 } },
      { new: true, upsert: true, session },
    );

    // Throw rather than skip. Skipping left the document unnumbered and the
    // failure surfaced later, in someone else's request.
    if (!counter) {
      throw new Error(
        `Could not allocate an adjustment number from counter '${counterName}'.`,
      );
    }

    const formattedSeq = counter.seq.toString().padStart(4, "0");
    this.adjustmentNumber = `ADJ-${currentYear}-${formattedSeq}`;
  }

  // 2. Line totals, the signed net, and the direction label.
  let total = 0;
  let estimated = 0;
  let increases = 0;
  let decreases = 0;

  if (this.items && this.items.length > 0) {
    this.items.forEach((item) => {
      if (!item.quantity) {
        throw new Error(
          "A stock adjustment line must move a non-zero quantity.",
        );
      }
      if (item.quantity > 0) increases++;
      else decreases++;

      // Signed: quantity carries the direction, unitCost is a magnitude.
      item.totalValue = Number((item.quantity * item.unitCost).toFixed(2));
      total += item.totalValue;
      estimated += item.quantity * (item.unitCostAtRequest ?? item.unitCost);
    });
  }

  this.totalAdjustmentValue = Number(total.toFixed(2));
  this.estimatedTotalValue = Number(estimated.toFixed(2));
  this.adjustmentType =
    increases && decreases ? "mixed" : decreases ? "decrease" : "increase";
});

export const StockAdjustment = mongoose.model<IStockAdjustment>(
  MODEL_NAMES.STOCK_ADJUSTMENT,
  stockAdjustmentSchema,
);
