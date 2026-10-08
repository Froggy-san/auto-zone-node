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
  "supplier-pending",
  "service-sale",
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
// ]; // ! Those the actual names of the collections in the database.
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
    product: { type: Schema.Types.ObjectId, ref: "products", required: true },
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
    user: { type: Schema.Types.ObjectId, ref: "users" }, // Who did it?
  },
  { timestamps: true },
);

const StockLogs = mongoose.model<IStockLog>("StockLog", StockLogSchema);

export default StockLogs;
