import mongoose, { Schema, Document } from "mongoose";
import { Counter } from "./counter.model";
import { MODEL_NAMES } from "../@types/modelNames";

export interface IAdjustmentItem {
  product: mongoose.Types.ObjectId;
  quantity: number; // The amount being added or removed (e.g., 2)
  unitCost: number; // The current WAC cost of the item at this exact moment
  totalValue: number; // quantity * unitCost
}

export const ADJUSTMENT_TYPES = ["increase", "decrease"] as const;
export const ADJUSTMENT_REASONS = [
  "shrinkage_lost",
  "damaged",
  "inventory_count",
  "found",
  "expired",
  "other",
] as const;
export const ADJUSTMENT_STATUSES = [
  "draft",
  "pending_approval",
  "completed",
  "canceled", //! i added that one
] as const;

type AdjustmentType = (typeof ADJUSTMENT_TYPES)[number];
type AdjustmentReason = (typeof ADJUSTMENT_REASONS)[number];
type AdjustmentStatus = (typeof ADJUSTMENT_STATUSES)[number];
export interface IStockAdjustment extends Document {
  _id: mongoose.Types.ObjectId;
  adjustmentNumber: string;
  adjustmentType: AdjustmentType;
  reason: AdjustmentReason;
  status: AdjustmentStatus;
  items: IAdjustmentItem[];
  totalAdjustmentValue: number;
  notes?: string;
  adjustedBy: mongoose.Types.ObjectId; // The user who reported it
  approvedBy?: mongoose.Types.ObjectId; // The manager who approved the write-off
  createdAt: Date;
  updatedAt: Date;
}

const adjustmentItemSchema = new Schema<IAdjustmentItem>({
  product: {
    type: Schema.Types.ObjectId,
    ref: MODEL_NAMES.PRODUCT,
    required: true,
  },
  quantity: { type: Number, required: true, min: 0.1 },
  unitCost: { type: Number, required: true },
  totalValue: { type: Number, required: true },
});

const stockAdjustmentSchema = new Schema<IStockAdjustment>(
  {
    adjustmentNumber: { type: String, unique: true },
    adjustmentType: {
      type: String,
      enum: ADJUSTMENT_TYPES,
      required: true,
    },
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
    notes: { type: String },
    adjustedBy: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.USERS,
      required: true,
    },
    approvedBy: { type: Schema.Types.ObjectId, ref: MODEL_NAMES.USERS },
  },
  { timestamps: true },
);

// Pre-save hook to generate adjustmentNumber and calculate totals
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

    if (counter) {
      const formattedSeq = counter.seq.toString().padStart(4, "0");
      this.adjustmentNumber = `ADJ-${currentYear}-${formattedSeq}`;
    }
  }

  // 2. Calculate the total financial value of the adjustment
  let total = 0;
  if (this.items && this.items.length > 0) {
    this.items.forEach((item) => {
      // Ensure sub-totals are correct
      item.totalValue = Number((item.quantity * item.unitCost).toFixed(2));
      total += item.totalValue;
    });
  }

  this.totalAdjustmentValue = Number(total.toFixed(2));
});

export const StockAdjustment = mongoose.model<IStockAdjustment>(
  "StockAdjustment",
  stockAdjustmentSchema,
);
