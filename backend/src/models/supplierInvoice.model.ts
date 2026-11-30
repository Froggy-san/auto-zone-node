import mongoose, { Schema, Document } from "mongoose";
import { Counter } from "./counter.model";
import { unallocatedFreight } from "../services/invoiceShipping.service";
import { MODEL_NAMES } from "../@types/modelNames";

export const SUPPLIER_INVOICE_STATUS = [
  "draft",
  "submitted",
  "approved",
  "canceled",
] as const;
/**
 * Does the money owed on THIS invoice match what has been paid on it? That is
 * the whole question, and `determinePaymentStatus` is the only writer.
 *
 * There is deliberately no "refunded" / "partially_refunded" here, although
 * one might expect it. Goods going back do not un-pay an invoice: the invoice
 * was billed and settled, and the refund is a separate obligation recorded on
 * the `SupplierReturn` (`refundStatus` / `creditStatus`) or on a
 * `DebitCreditNote`. Stamping "refunded" on the invoice would claim the
 * supplier gave back what they charged for it, which is a different fact and
 * one already recorded elsewhere - two sources of truth for one event.
 *
 * An overpayment being handed back is not a case for it either: that lowers
 * `amountPaid`, and this function then reads "paid" again on its own.
 *
 * Both values were in this enum and unreachable - nothing ever produced them -
 * so no stored document can hold one.
 */
export const SUPPLIER_PAYMENT_STATUS_VALUES = [
  "paid",
  "partially_paid",
  "unpaid",
  "overpaid",
] as const;

export const FULLFILLMENT_STATUS_VALUES = [
  "pending",
  "partially-received",
  "received",
  "returned",
  "canceled",
] as const;

export type SupplierInvoiceStatus = (typeof SUPPLIER_INVOICE_STATUS)[number];
export type FulfillmentStatus = (typeof FULLFILLMENT_STATUS_VALUES)[number];
export type SupplierPaymentStatus =
  (typeof SUPPLIER_PAYMENT_STATUS_VALUES)[number];

export interface IInvoiceItem {
  _id: mongoose.Types.ObjectId;
  product: mongoose.Types.ObjectId;
  orderedQuantity: number;
  receivedQuantity: number;
  costPriceBeforeTax: number;
  discountPercentage: number;
  taxRatePercentage: number;
  netLineTotal: number;
  /**
   * FROZEN FREIGHT. Total shipping money this line's RECEIVED units have
   * absorbed, stamped at the moment they were received.
   *
   * Stored as a total rather than a per-unit rate because a line can be
   * received in several batches at different rates; per-unit is derived as
   * `shippingAbsorbed / receivedQuantity`.
   *
   * Once absorbed, freight is never re-allocated: changing another line's
   * quantity, or deleting a line, must not move cost onto (or off) units that
   * already arrived. Only UNABSORBED freight is spread, and only over units
   * that have not arrived yet. See src/services/invoiceShipping.service.ts.
   */
  shippingAbsorbed: number;
  /**
   * SHORT-CLOSED. The supplier will never deliver the rest of this line, so it
   * is closed at whatever actually arrived.
   *
   * `orderedQuantity` is left untouched (it is what the supplier billed, and an
   * approved invoice never rewrites its own totals). Instead this flag tells
   * the rest of the system to stop waiting:
   *   - fulfillment treats the line as satisfied at `receivedQuantity`
   *   - the freight pool stops counting the undelivered units as "still to
   *     arrive", so their share becomes `unallocatedShipping`
   *   - a credit DebitCreditNote carries the value of the undelivered goods
   * See `shortCloseSupplierItem`.
   */
  isShortClosed?: boolean;
  /** Units written off when the line was short-closed (ordered - received). */
  shortClosedQuantity?: number;
  shortClosedAt?: Date;
  /**
   * The credit note raised by the short-close. Stored so reopening can find
   * the right note: a line may carry several notes over its life (a cost
   * adjustment as well as a short-close), and matching one by shape would be
   * guesswork.
   */
  shortCloseNoteId?: mongoose.Types.ObjectId;
  originalRetailPriceBaseline?: number;
  newRetailPrice?: number;
  newSalePrice?: number;
  /**
   * UNUSED - no code path sets this, and a supplier return deliberately does
   * not. An invoice line records what the supplier billed and what physically
   * arrived; goods leaving again later is a `SupplierReturn`, a separate
   * document, and `receivedQuantity` is never reduced to reflect it (it is the
   * basis for `shippingAbsorbed` and for the return quantity limit, which
   * subtracts already-returned quantities instead).
   *
   * Before setting it, read `activeLines()` in invoiceShipping.service.ts:
   * this flag takes the line out of the freight pool, which would re-spread
   * its freight onto other lines at the next bill correction.
   */
  isReturned: boolean;
  expiresAt?: Date; // Made optional since not all parts have expiry
  createdAt: Date;
  updatedAt: Date;
  note?: string;
}

export type CreateSupplierInvoiceInput = Omit<IInvoiceItem, "_id">;

export interface ISupplierInvoice extends Document {
  createdBy: mongoose.Types.ObjectId;
  invoiceNumber: string; // Supplier's official bill number
  supplierId: mongoose.Types.ObjectId; // Reference to the supplier
  items: IInvoiceItem[];
  subTotal: number; // Sum of all items before invoice-wide adjustments
  shippingAndFees: number;
  /**
   * VIRTUAL. Freight that currently has nowhere to be capitalized, because no
   * unreceived units are left to absorb it (e.g. the last open line was
   * deleted after everything else had arrived).
   *
   * It is still owed to the supplier — `grandTotal` always includes the full
   * `shippingAndFees` — so this is purely a record of cost sitting in expense
   * rather than in stock. It is deliberately NOT a debit/credit note (those
   * change what you owe) and NOT a ledger row (the invoice's cost already
   * reaches the ledger when it is paid).
   *
   * Derived rather than stored on purpose: committing it would strand the
   * money. If the invoice is reopened (a line added, or an ordered quantity
   * raised), that freight has somewhere to go again and this returns to 0.
   */
  readonly unallocatedShipping: number;
  totalTax: number; // Total accumulated tax value
  totalDiscount: number; // Total accumulated discount value
  grandTotal: number; // Final amount paid out of the garage wallet
  amountPaid: number;
  status: SupplierInvoiceStatus;
  fulfillmentStatus: FulfillmentStatus;
  paymentStatus: SupplierPaymentStatus;
  note?: string;
  createdAt: Date;
  updatedAt: Date;
  fulfilledAt?: Date;
}

const invoiceItemSchema = new Schema(
  {
    product: { type: Schema.Types.ObjectId, ref: MODEL_NAMES.PRODUCT, required: true },
    orderedQuantity: {
      type: Number,
      required: true,
      min: 1,
    },
    receivedQuantity: { type: Number, required: true, min: 0, default: 0 },
    /**
     * WHAT THE SUPPLIER CHARGED PER UNIT, BEFORE DISCOUNT AND TAX.
     *
     * `min: 0`, not a positive floor. **Zero is a real price**: a free sample,
     * a warranty replacement, a no-charge part sent to make good a short
     * delivery. Forbidding it would force the admin to invent a figure the
     * supplier never billed, which is the same failure
     * `adjustSupplierItemCost` avoids by refusing to make them falsify an
     * invoice to match a correction. Under weighted average costing, units
     * arriving at 0 genuinely do pull the average down - that is not a
     * distortion, it is what getting goods for nothing does. (Distinct from
     * the zero-WAC problem on stock adjustments, which is a pool with NO cost
     * basis at all, not priced units joined by free ones.)
     *
     * Negative is refused, because a purchase line cannot charge us less than
     * nothing - a supplier paying us is a credit note, not a line item. The
     * floor lives here as well as in Zod because a script, import or backfill
     * never passes through the validator, and because a trustworthy zero is
     * what lets `isOverRefund` treat a zero-cost line as a real ceiling of 0
     * rather than as "no basis to compare against".
     */
    costPriceBeforeTax: {
      type: Number,
      required: true,
      min: [0, "A line cost cannot be negative - a supplier paying us is a credit note, not a purchase line."],
    },
    discountPercentage: { type: Number, default: 0 }, // Individual line discount
    taxRatePercentage: { type: Number, default: 14 }, // Standard local tax rate (e.g., 14% VAT)
    originalRetailPriceBaseline: { type: Number },
    newRetailPrice: { type: Number },
    newSalePrice: { type: Number },
    netLineTotal: { type: Number, required: true },
    // Frozen freight — see IInvoiceItem.shippingAbsorbed. Server-managed only.
    shippingAbsorbed: { type: Number, default: 0, min: 0 },
    // Short-close — see IInvoiceItem.isShortClosed. Server-managed only.
    isShortClosed: { type: Boolean, default: false },
    shortClosedQuantity: { type: Number, default: 0, min: 0 },
    shortClosedAt: { type: Date },
    shortCloseNoteId: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.DEBIT_CREDIT_NOTE,
    },
    /**
     * LEGACY / INTERNAL. "This line is dead" - `activeLines()` reads it to
     * take the line out of the freight pool, and the received quantity is
     * treated as 0 while it is set.
     *
     * NOT settable through the API, and must not be wired to returns. A
     * return is goods going back on a `SupplierReturn`, which deliberately
     * leaves `receivedQuantity` alone: the invoice records what the supplier
     * actually delivered, and that is also the basis for `shippingAbsorbed`
     * and for the return quantity limit. Setting this on a return would
     * re-spread the line's freight across the OTHER lines at the next bill
     * correction, moving their WAC because something happened to a different
     * product. "Nothing more is coming" is `isShortClosed`.
     *
     * The only writer left is the invoice-cancel path, where it is redundant
     * with `status === "canceled"`. It should eventually be deleted and
     * `activeLines()` keyed on `isShortClosed` alone; that is a data
     * migration plus ~30 branches in this controller, so it is its own change.
     */
    isReturned: { type: Boolean, default: false },
    expiresAt: { type: Date },
    note: String,
  },
  { _id: true, timestamps: true },
);

const supplierInvoiceSchema = new Schema<ISupplierInvoice>(
  {
    createdBy: { type: mongoose.Types.ObjectId, ref: MODEL_NAMES.USERS, required: true },

    fulfilledAt: {
      type: Date,
    },
    invoiceNumber: { type: String, required: true, unique: true, trim: true },
    supplierId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: MODEL_NAMES.SUPPLIER,
      required: true,
    },
    items: [invoiceItemSchema],
    subTotal: { type: Number, required: true },
    totalTax: { type: Number, required: true },
    totalDiscount: { type: Number, required: true },
    grandTotal: { type: Number, required: true },
    shippingAndFees: {
      type: Number,
      default: 0,
    },
    // NOTE: `unallocatedShipping` is a VIRTUAL, defined below the schema — see
    // ISupplierInvoice.unallocatedShipping for why it is derived, not stored.
    amountPaid: { type: Number, default: 0 },
    // --- 1. DOCUMENT STATUS (The Paperwork) ---
    // Tracks the lifecycle of the digital record itself.
    // 'draft': Admin is still typing. Items/prices can be edited. Not visible to accounting.
    // 'open': Order is locked and finalized. Items cannot be edited anymore.
    // 'canceled': Order was voided before any money or parts moved.
    status: {
      type: String,
      enum: SUPPLIER_INVOICE_STATUS,
      default: "draft",
    },
    // --- 2. PHYSICAL STATUS (The Boxes) ---
    // Tracks the actual physical goods arriving at the garage on a truck.
    // 'pending': Waiting for delivery.
    // 'partially-received': Some boxes arrived, others are on backorder.
    // 'received': All items are physically on the garage shelves.
    // 'returned': Goods were sent back to the supplier.
    fulfillmentStatus: {
      type: String,
      enum: FULLFILLMENT_STATUS_VALUES,
      default: "pending",
    },
    // --- 3. FINANCIAL STATUS (The Money) ---
    // Tracks the cash leaving the garage's bank account.
    // Automated strictly by the FinancialTransaction controllers.
    paymentStatus: {
      type: String,
      enum: SUPPLIER_PAYMENT_STATUS_VALUES,
      default: "unpaid",
    },
    note: String,
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

// Freight with nothing left to absorb it. Derived so it can never be stranded;
// see ISupplierInvoice.unallocatedShipping and invoiceShipping.service.ts.
supplierInvoiceSchema.virtual("unallocatedShipping").get(function (
  this: ISupplierInvoice,
) {
  return unallocatedFreight({
    shippingAndFees: this.shippingAndFees,
    items: this.items,
  });
});

supplierInvoiceSchema.pre("validate", async function () {
  // We removed 'next' entirely. Because this is an async function,
  // Mongoose automatically handles the promise resolution and error catching.
  if (this.isNew && !this.invoiceNumber) {
    const currentYear = new Date().getFullYear();
    const counterName = `invoiceNumber_${currentYear}`;
    const session = this.$session();

    const counter = await Counter.findByIdAndUpdate(
      counterName,
      { $inc: { seq: 1 } },
      { new: true, upsert: true, session },
    );

    if (counter) {
      const formattedSeq = counter.seq.toString().padStart(4, "0");
      this.invoiceNumber = `INV-${currentYear}-${formattedSeq}`;
    }
  }
});
// Serves supplierBalance.service: sum what is still owed to one supplier.
// Ordered so the $match prefix (supplierId + status + paymentStatus) is an
// index scan, and grandTotal/amountPaid are in the index too, so the
// aggregation never has to fetch the invoice documents themselves.
supplierInvoiceSchema.index({
  supplierId: 1,
  status: 1,
  paymentStatus: 1,
  grandTotal: 1,
  amountPaid: 1,
});

export const SupplierInvoice = mongoose.model<ISupplierInvoice>(
  "SupplierInvoice",
  supplierInvoiceSchema,
);
// export type FulfillmentStatus =
//   | "pending"
//   | "partially-received"
//   | "received"
//   | "returned"
//   | "canceled";
// export type SupplierPaymentStatus =
//   | "paid"
//   | "partially-paid"
//   | "unpaid"
//   | "refunded"
//   |"overpaid"
// export const FULLFILLMENT_STATUS_VALUES: FulfillmentStatus[] = [
//   "pending",
//   "partially-received",
//   "received",
//   "returned",
//   "canceled",
// ];
// export const SUPPLIER_PAYMENT_STATUS_VALUES: SupplierPaymentStatus[] = [
//   "paid",
//   "partially-paid",
//   "unpaid",
//   "refunded",
// ];
