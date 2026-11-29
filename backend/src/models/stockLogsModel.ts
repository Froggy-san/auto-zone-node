import mongoose, { Schema, Document } from "mongoose";
import { MODEL_NAMES, ReferenceType } from "../@types/modelNames";

/**
 * WHY A MOVEMENT HAPPENED. One value per flow that can change `Product.stock`,
 * and adding a stock-mutating flow means adding one here.
 *
 * Three values were removed because they described the same event as another
 * and nothing wrote them, which is worse than merely untidy: a reader has to
 * guess which of the near-synonyms a report should group on, and
 * `isStockTouched` guessed wrong for months - it looked for "adjustment"
 * while every stock adjustment wrote "stock-adjustment", so write-offs did
 * not block a retroactive cost edit. The removals:
 *
 *   "adjustment"            -> "stock-adjustment"  (what the flow writes)
 *   "correction-adjustment" -> "manual-correction" (the admin fixing a typo)
 *   "supplier-pending"      -> never written; a pending invoice moves no stock
 *
 * "initial-stock" is kept although nothing writes it yet: a product created
 * with opening stock is a real event that wants its own reason, distinct from
 * a receipt, and it is the natural home for an inventory import.
 */
export const STOCK_CHANGE_REASON = [
  // --- goods leaving on a sale, and coming back -------------------------
  "service-sale",
  "retail-sale",
  "customer-return",
  "sale-quantity-updated",
  "service-deleted",
  "product-sold-deleted",

  // --- the supplier side -----------------------------------------------
  "initial-stock",
  "supplier-restock",
  "supplier-return",
  "supplier-return-cancellation",
  // The invoice record itself was removed.
  "supplier-delete",
  // The whole invoice was voided, so everything it put on the shelf comes
  // back off. Distinct from "manual-correction" (the admin fixing a
  // mistyped received quantity on a live document) and from
  // "supplier-delete" (the invoice record itself being removed).
  "invoice-canceled",

  // --- counted variances and value-only movements -----------------------
  "stock-adjustment",
  "manual-correction",
  // change === 0: a revaluation, not a movement. See the contract on
  // `unitCost` / `totalValueChange` below.
  "cost-adjustment",
] as const;
export type StockChangeReason = (typeof STOCK_CHANGE_REASON)[number];

export const REFERENCE_TYPE_VALUES = Object.values(MODEL_NAMES);
// export const REFERENCE_TYPE_VALUES: ReferenceType[] = [
//   "supplierInvoices",
//   "services",
// ]; // ! These are the actual names of the collections in the database.
export interface IStockLog extends Document {
  product: mongoose.Types.ObjectId;
  change: number;
  previousStock: number;
  currentStock: number;

  // --- valuation additions ---
  unitCost?: number; // cost per unit for THIS movement
  // (invoice cost on restock, WAC at time of sale/return)
  previousWac: number; // WAC snapshot before this change
  currentWac: number; // WAC snapshot after this change
  totalValueChange?: number; // change * unitCost, signed — for quick financial audit

  reason: StockChangeReason;
  referenceId: mongoose.Types.ObjectId;
  referenceType?: ReferenceType;
  user: mongoose.Types.ObjectId;
  isDeleted?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

const StockLogSchema = new Schema<IStockLog>(
  {
    product: { type: Schema.Types.ObjectId, ref: MODEL_NAMES.PRODUCT, required: true },
    change: { type: Number, required: true }, // e.g., -2 or +10
    isDeleted: {
      type: Boolean,
      default: false,
    },
    previousStock: { type: Number, required: true },
    currentStock: { type: Number, required: true },
    unitCost: {
      type: Number,
      default: 0,
    }, // cost per unit for THIS movement
    // (invoice cost on restock, WAC at time of sale/return)
    previousWac: {
      type: Number,
      default: 0,
    }, // WAC snapshot before this change
    currentWac: { type: Number, default: 0 }, // WAC snapshot after this change
    totalValueChange: {
      type: Number,
      default: 0,
    },
    reason: {
      type: String,
      enum: STOCK_CHANGE_REASON,
      required: true,
    },
    referenceId: {
      type: Schema.Types.ObjectId,
      required: true,
      refPath: "referenceType", // <-- tells Mongoose: "go look at referenceType to know which model this points to"
    },
    referenceType: {
      type: String,
      required: true,
      enum: REFERENCE_TYPE_VALUES,
    },
    // Flexible: could be Service ID or Restock ID
    user: { type: Schema.Types.ObjectId, ref: MODEL_NAMES.USERS }, // Who did it?
  },
  { timestamps: true },
);

// StockLog is the highest-volume collection in the system and had no indexes
// at all, so every one of these was a full scan that grows forever.
//
// 1. isStockTouched() - "has anything consumed this product since <date>?" -
//    runs on every retroactive edit path (invoice edit, item edit, cost
//    adjustment, freight correction, delete), once PER LINE, inside a write
//    transaction. Equality on product + isDeleted, then a range on createdAt,
//    which is exactly this key order; `reason` and `change` stay as in-memory
//    filters because neither is selective.
StockLogSchema.index({ product: 1, isDeleted: 1, createdAt: -1 });

// 2. The movement history of one product (the product detail page).
StockLogSchema.index({ product: 1, createdAt: -1 });

// 3. "What stock moved because of this document?" - the audit trail from an
//    invoice, return or adjustment back to the units it moved.
StockLogSchema.index({ referenceType: 1, referenceId: 1 });

const StockLogs = mongoose.model<IStockLog>(MODEL_NAMES.STOCK_LOGS, StockLogSchema);

export default StockLogs;
