import mongoose, { Schema, Document } from "mongoose";
import { MODEL_NAMES, ReferenceType } from "../@types/modelNames";

export const STOCK_CHANGE_REASON = [
  "service-sale",
  "customer-return",
  "initial-stock",
  "supplier-restock",
  "supplier-return",
  "supplier-return-cancellation",
  "supplier-delete",
  // The whole invoice was voided, so everything it put on the shelf comes
  // back off. Distinct from "manual-correction" (the admin fixing a
  // mistyped received quantity on a live document) and from
  // "supplier-delete" (the invoice record itself being removed).
  "invoice-canceled",
  "supplier-pending",
  "retail-sale",
  "adjustment",
  "stock-adjustment",
  "manual-correction",
  "service-deleted",
  "sale-quantity-updated",
  "product-sold-deleted",
  "cost-adjustment",
  "correction-adjustment",
] as const;
export type StockChangeReason = (typeof STOCK_CHANGE_REASON)[number];

// | "service-sale"
// | "customer-return"
// | "initial-stock"
// | "supplier-restock"
// | "supplier-return"
// | "supplier-return-cancellation"
// | "supplier-delete"
// | "retail-sale"
// | "adjustment"
// | "manual-correction"
// | "service-deleted"
// | "sale-quantity-updated"
// | "product-sold-deleted" ;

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
    product: { type: Schema.Types.ObjectId, ref: "Product", required: true },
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
    user: { type: Schema.Types.ObjectId, ref: "User" }, // Who did it?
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

const StockLogs = mongoose.model<IStockLog>("StockLog", StockLogSchema);

export default StockLogs;
