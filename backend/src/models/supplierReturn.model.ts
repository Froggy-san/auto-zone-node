import mongoose, { Schema, Document, Types } from "mongoose";
import { Counter } from "./counter.model";
import { MODEL_NAMES } from "../@types/modelNames";
import { FinancialPaymentMethod } from "./financialTransaction.model";
import { formatNumberToFixed } from "../utils/helper";

export const SUPPLIER_RETURN_REASONS = [
  "defective",
  "wrong_item",
  "excess_stock",
  "other",
] as const;

/**
 * How the supplier settles the return. Exactly one of two trackers applies:
 *   - "supplier_credit"       -> no money moves. On completion the return becomes
 *                                store credit; track it with `creditApplied` /
 *                                `creditStatus`. `refundStatus` is "not_applicable".
 *   - anything else (cash-like) -> the supplier pays us back. Track it with
 *                                `refundAmountReceived` / `refundStatus`.
 *                                `creditStatus` is "not_applicable".
 *
 * `satisfies` guarantees every refund method is also a valid ledger
 * payment method, because cash refunds are copied into
 * FinancialTransaction.paymentMethod.
 */
export const SUPPLIER_REFUND_METHODS = [
  "cash",
  "bank_transfer",
  "supplier_credit",
  "stripe",
] as const satisfies readonly FinancialPaymentMethod[];

/** Refund methods where the supplier actually pays money back. */
export const CASH_REFUND_METHODS = [
  "cash",
  "bank_transfer",
  "stripe",
] as const satisfies readonly (typeof SUPPLIER_REFUND_METHODS)[number][];

export const SUPPLIER_RETURN_STATUSES = [
  "draft",
  "shipped",
  "delivered",
  "completed",
  "canceled",
] as const;

/** Cash-refund tracker. "not_applicable" for `supplier_credit` returns. */
export const SUPPLIER_REFUND_STATUSES = [
  "not_applicable", // For supplier_credit (see creditStatus instead)
  "pending",
  "partially_received",
  "received",
] as const;
/** Store-credit tracker. "not_applicable" for cash-like returns. */
export const CREDIT_APPLICATION_STATUSES = [
  "not_applicable", // For cash, bank_transfer, stripe
  "unapplied", // Credit received, but $0 spent
  "partially_applied", // Some credit spent
  "fully_applied", // All credit spent
] as const;

export type SupplierReturnReason = (typeof SUPPLIER_RETURN_REASONS)[number];
export type SupplierRefundMethod = (typeof SUPPLIER_REFUND_METHODS)[number];
export type SupplierReturnStatus = (typeof SUPPLIER_RETURN_STATUSES)[number];
export type SupplierRefundStatus = (typeof SUPPLIER_REFUND_STATUSES)[number];
export type CreditApplicationStatus =
  (typeof CREDIT_APPLICATION_STATUSES)[number];

/**
 * Derives the cash-refund status. Pure, so controllers can preview it, but
 * the pre("validate") hook below is what actually keeps it in sync — you
 * never need to set `refundStatus` by hand.
 */
export const deriveSupplierRefundStatus = (
  refundMethod: SupplierRefundMethod,
  grandTotalRefund: number,
  refundAmountReceived: number,
): SupplierRefundStatus => {
  // Store credit never "receives" a refund; its lifecycle is creditStatus.
  if (refundMethod === "supplier_credit") return "not_applicable";

  if (!refundAmountReceived || refundAmountReceived <= 0) return "pending";

  // Within 1 cent counts as fully received (protects against float drift).
  if (refundAmountReceived >= grandTotalRefund - 0.01) return "received";

  return "partially_received";
};

export interface ISupplierReturnItem {
  /**
   * The line's own id. Several lines may reference the SAME `invoiceItemId` on
   * purpose — 5 units returned as defective at full refund and 2 as excess
   * stock at a lower rate are one shipment but two lines, each with its own
   * `reason` and `lineRestockingFee`. So this, not `invoiceItemId`, is what
   * identifies a line when one is edited.
   */
  _id?: Types.ObjectId;
  invoiceItemId: Types.ObjectId;
  product: Types.ObjectId;
  quantity: number;
  unitRefundAmount: number; // The exact amount the supplier agreed to refund per unit (usually original cost)
  lineRestockingFee: number; // If the supplier charges a fee specifically for this item
  netLineRefund: number; // (quantity * unitRefundAmount) - lineRestockingFee
  reason: SupplierReturnReason;
}

export interface ISupplierReturn extends Document {
  returnNumber: string; // e.g., RET-1001
  supplier: Types.ObjectId;
  originalInvoice: Types.ObjectId; // Links directly back to the locked invoice
  items: ISupplierReturnItem[];

  // Financial Totals
  subTotalRefund: number; // Sum of all items' netLineRefund
  returnShippingCost: number; // Shipping costs incurred to send it back
  /**
   * A restocking / handling fee the supplier charges for the WHOLE return,
   * not tied to any one line. Supplied by the admin, same as
   * `returnShippingCost`, and deducted once in `grandTotalRefund`.
   *
   * It is NOT the sum of the per-line `lineRestockingFee` values. Those are
   * already deducted inside each `netLineRefund`, and therefore inside
   * `subTotalRefund`, so adding them here too would deduct them twice and
   * under-claim the refund. Use the `totalLineRestockingFees` virtual if you
   * want that roll-up.
   */
  totalRestockingFees: number;
  /** Virtual: Σ items[].lineRestockingFee, already inside subTotalRefund. */
  readonly totalLineRestockingFees: number;
  grandTotalRefund: number; // subTotalRefund - returnShippingCost - totalRestockingFees
  /** CASH-LIKE returns only: money the supplier has actually paid back (incl. write-offs). */
  refundAmountReceived: number;
  /** SUPPLIER_CREDIT returns only: how much of this return's credit has been spent on invoices. */
  creditApplied?: number;
  /** Virtual: grandTotalRefund − creditApplied (supplier_credit only, else undefined). */
  readonly remainingCredit?: number;

  /** When the supplier accepted the return. For supplier_credit returns this is when the credit was granted (FIFO order). */
  completedAt?: Date;
  shippedAt?: Date;
  deliveredAt?: Date;
  canceledAt?: Date;

  // Statuses
  returnStatus: SupplierReturnStatus;
  refundStatus: SupplierRefundStatus;
  refundMethod: SupplierRefundMethod;
  creditStatus: CreditApplicationStatus;

  // Metadata
  notes: string;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const supplierReturnItemSchema = new Schema<ISupplierReturnItem>({
  invoiceItemId: {
    type: Schema.Types.ObjectId,
    required: true,
  },
  product: {
    type: Schema.Types.ObjectId,
    ref: MODEL_NAMES.PRODUCT,
    required: true,
  },
  quantity: {
    type: Number,
    required: true,
    min: [0.1, "Return quantity must be greater than 0"], // It is 0.1 in case you sell liquids/wire by the meter
  },
  unitRefundAmount: {
    type: Number,
    required: true,
    min: 0,
  },
  lineRestockingFee: {
    type: Number,
    default: 0,
    min: 0,
  },
  netLineRefund: {
    type: Number,
    required: true,
  },
  reason: {
    type: String,
    enum: SUPPLIER_RETURN_REASONS,
    default: "defective",
  },
});

const supplierReturnSchema = new Schema<ISupplierReturn>(
  {
    returnNumber: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
    },
    supplier: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.SUPPLIER,
      required: true,
    },
    originalInvoice: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.SUPPLIER_INVOICE,
      required: true,
    },
    items: [supplierReturnItemSchema],

    // Totals
    subTotalRefund: { type: Number, required: true, default: 0 },
    returnShippingCost: { type: Number, default: 0 },
    totalRestockingFees: { type: Number, default: 0 },
    grandTotalRefund: { type: Number, required: true, default: 0 },
    refundAmountReceived: { type: Number, default: 0 },

    // Credit Tracking Fields

    creditApplied: {
      type: Number,
      default: 0,
    },

    completedAt: { type: Date },

    // Enums
    returnStatus: {
      type: String,
      enum: SUPPLIER_RETURN_STATUSES,
      default: "draft",
    },
    refundStatus: {
      type: String,
      enum: SUPPLIER_REFUND_STATUSES,
      default: "pending",
    },
    refundMethod: {
      type: String,
      enum: SUPPLIER_REFUND_METHODS,
      required: true,
    },

    creditStatus: {
      type: String,
      enum: CREDIT_APPLICATION_STATUSES,
      default: "not_applicable",
    },

    // Metadata
    notes: { type: String, trim: true },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.USERS,
      required: true,
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

//  Virtual for Remaining Credit

// Roll-up of the per-line fees, derived so it can never disagree with the
// items. Note these are ALREADY deducted inside subTotalRefund; this is for
// display, not for arithmetic on the grand total.
supplierReturnSchema.virtual("totalLineRestockingFees").get(function (
  this: ISupplierReturn,
) {
  const total = (this.items || []).reduce(
    (sum, item) => sum + (Number(item.lineRestockingFee) || 0),
    0,
  );
  return Number(total.toFixed(2));
});

supplierReturnSchema.virtual("remainingCredit").get(function (
  this: ISupplierReturn,
) {
  if (this.refundMethod === "supplier_credit") {
    const applied = this.creditApplied || 0;
    return Math.max(0, formatNumberToFixed(this.grandTotalRefund - applied, 2));
  }
  return undefined; // Returns undefined for cash, bank, stripe
});

// CHANGED to 'validate' so it runs before Mongoose checks for required fields
supplierReturnSchema.pre("validate", async function () {
  if (this.refundMethod === "supplier_credit") {
    // 1. Ensure creditApplied has a starting value
    if (this.creditApplied == null) {
      this.creditApplied = 0;
    }

    // 2. Safely perform the cross-field validation here instead of inline
    if (this.creditApplied > this.grandTotalRefund) {
      this.invalidate(
        "creditApplied",
        "Credit applied cannot exceed the grand total refund amount.",
      );
    }

    // 3. Set the correct status
    if (this.creditApplied <= 0) {
      this.creditStatus = "unapplied";
    } else if (this.creditApplied >= this.grandTotalRefund) {
      this.creditStatus = "fully_applied";
    } else {
      this.creditStatus = "partially_applied";
    }
  } else {
    // If it's cash, bank transfer, etc., wipe the credit fields completely
    this.creditApplied = undefined;
    this.creditStatus = "not_applicable";
  }

  // 4. Keep the cash-refund tracker in sync (the credit tracker is handled above).
  this.refundStatus = deriveSupplierRefundStatus(
    this.refundMethod,
    this.grandTotalRefund,
    this.refundAmountReceived,
  );

  if (this.isNew && !this.returnNumber) {
    const currentYear = new Date().getFullYear();
    const counterName = `returnNumber_${currentYear}`;
    const session = this.$session();

    const counter = await Counter.findByIdAndUpdate(
      counterName,
      { $inc: { seq: 1 } },
      { new: true, upsert: true, session },
    );

    if (counter) {
      const formattedSeq = counter.seq.toString().padStart(4, "0");
      this.returnNumber = `RET-${currentYear}-${formattedSeq}`;
    }
  }
});

// Serves supplierBalance.service: find/sum this supplier's UNSPENT store
// credit. The creditStatus filter keeps fully-applied returns out of the scan,
// and the trailing fields make the sum coverable by the index alone.
supplierReturnSchema.index({
  supplier: 1,
  refundMethod: 1,
  returnStatus: 1,
  creditStatus: 1,
  grandTotalRefund: 1,
  creditApplied: 1,
});

// supplierReturnSchema.pre("findOneAndDelete", async function (next:NextFunction) {})
export const SupplierReturn = mongoose.model<ISupplierReturn>(
  MODEL_NAMES.SUPPLIER_RETURN,
  supplierReturnSchema,
);
