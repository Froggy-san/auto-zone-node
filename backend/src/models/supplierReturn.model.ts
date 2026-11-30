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
  "card",
  "wallet",
  "supplier_credit",
] as const satisfies readonly FinancialPaymentMethod[];

/**
 * Refund methods where the supplier actually pays money back.
 *
 * `cheque` is deliberately absent, and this is not an oversight: a refund
 * arrives from the SUPPLIER, and a cheque they send us is an instrument we
 * then have to bank and wait on. Accepting one here would need the same
 * clearing treatment as a cheque we write, with the uncertainty pointing the
 * other way - so it is left out until that is wanted, rather than recorded as
 * if the money were already ours.
 */
export const CASH_REFUND_METHODS = [
  "cash",
  "bank_transfer",
  "card",
  "wallet",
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
  /**
   * What these units were worth in OUR books when they physically left the
   * shelf: `quantity x weightedAverageCost at that moment`. Stamped when the
   * return is shipped, cleared if it is cancelled and the goods come back.
   *
   * Stored, not derived, because it cannot be recomputed: the WAC at shipment
   * is gone as soon as the next purchase of that product lands. It is used for
   * two things:
   *   - the cancel path restores the units carrying the value they LEFT with,
   *     instead of today's average, which would invent or destroy value;
   *   - `costingVariance` on the return, which is this value against what the
   *     supplier billed — a costing artifact, kept apart from the real losses
   *     in `realReturnCost`.
   *
   * Note what it is NOT: the price the supplier refunds. That is
   * `unitRefundAmount`, and the two differ whenever the product has been
   * re-bought at another price since the original invoice. Under weighted
   * average costing units always leave at the current average, so that
   * difference is a real result, not an error to be corrected.
   */
  inventoryValueAtShipment?: number;
  /**
   * What the SUPPLIER originally charged for one of these units on the
   * invoice: base cost - discount + tax, freight excluded. Snapshotted while
   * the return is a draft.
   *
   * One of the four points the return straddles, which together make the
   * result decomposable:
   *
   *   inventoryValueAtShipment                     worth to US    (WAC, landed)
   *   billedUnitCost + inboundFreightPerUnit       cost to LAND these units
   *   billedUnitCostAtReturn                       the supplier's goods charge
   *   unitRefundAmount                             what they give back
   *
   * Each gap is one cause, and they sum to the whole drop:
   *   1 -> 2  `costingVariance`             the average moved. NOT a loss.
   *   2 -> 3  `unrecoveredInboundFreight`   freight in, never refunded. A loss.
   *   3 -> 4  `refundShortfall`             the supplier kept cash. A loss.
   *
   * Measure the result against the refund alone and all three collapse into
   * one unexplainable number. Skip point 2 and the freight hides inside the
   * variance, which then reads non-zero on a product whose price never moved.
   */
  billedUnitCostAtReturn?: number;
  /**
   * Inbound freight one of these units absorbed when it was received
   * (`invoiceItem.shippingAbsorbed / receivedQuantity`). Snapshotted with
   * `billedUnitCostAtReturn`.
   *
   * It is capitalized into the unit's cost on the way in, but a supplier
   * refunds goods, never the freight you paid to have them delivered. So when
   * the unit goes back this money is simply gone - see
   * `unrecoveredInboundFreight`. It is held per-unit rather than as a total
   * because a line can be received in batches at different freight rates, and
   * the rate at receipt is what these particular units carried.
   */
  inboundFreightPerUnitAtReturn?: number;
  /**
   * WHY THE SUPPLIER IS GIVING BACK MORE THAN THEY CHARGED.
   *
   * Required exactly when `unitRefundAmount` exceeds `billedUnitCostAtReturn`,
   * and refused otherwise. It is the acknowledgement half of a SOFT cap: an
   * over-refund is a real thing - a price rise honoured on a replacement, a
   * goodwill credit, a supplier refunding tax or freight they did not have to
   * - so a hard `max` would make the system refuse something that happened.
   * But it is indistinguishable from a slipped decimal point by the numbers
   * alone, and nothing downstream can tell them apart:
   *
   *   - `refundShortfall` goes negative, which the model reads as "the
   *     supplier over-refunded" - a real signal, produced by a typo;
   *   - `realReturnCost` drops and can go below zero, so the return reports
   *     a GAIN;
   *   - `pendingSupplierRefunds` books a receivable the supplier will never
   *     pay, and the only route out is `writeOffSupplierReturnBalance`, which
   *     books a loss for an obligation that never existed.
   *
   * So the server asks instead of guessing, the same division as
   * `adjustSupplierItemCost` requiring `origin`. Stored rather than merely
   * checked, because the answer is what someone reconciling the supplier's
   * statement needs: the figure disagrees with the invoice on purpose, and
   * this says on whose authority.
   *
   * Per LINE, not per return: one shipment can carry a line refunded normally
   * and a line refunded above cost, for different reasons.
   */
  overRefundReason?: string;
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
  /** Virtual: Σ items[].inventoryValueAtShipment — book value of goods that left. */
  readonly returnedInventoryValue: number;
  /** Virtual: Σ quantity × billedUnitCostAtReturn — what the supplier charged. */
  readonly billedValueReturned: number;
  /**
   * Virtual: billedValueReturned + unrecoveredInboundFreight — what these
   * units cost to LAND on the shelf, and therefore what they entered the WAC
   * pool at. The basis `costingVariance` measures against.
   */
  readonly landedValueReturned: number;
  /** Virtual: Σ quantity × unitRefundAmount — gross refund agreed, before fees. */
  readonly grossRefundAgreed: number;
  /**
   * Virtual: returnedInventoryValue − landedValueReturned; null before
   * shipment. A measurement artifact of weighted average costing, NOT a loss.
   */
  readonly costingVariance: number | null;
  /** Virtual: billedValueReturned − grossRefundAgreed. A real loss (signed). */
  readonly refundShortfall: number;
  /** Virtual: Σ quantity × inboundFreightPerUnitAtReturn. A real loss. */
  readonly unrecoveredInboundFreight: number;
  /** Virtual: the sum of the real losses only — the variance is excluded. */
  readonly realReturnCost: number;
  grandTotalRefund: number; // subTotalRefund - returnShippingCost - totalRestockingFees
  /** CASH-LIKE returns only: money the supplier has actually paid back (incl. write-offs). */
  refundAmountReceived: number;
  /** SUPPLIER_CREDIT returns only: how much of this return's credit has been spent on invoices. */
  creditApplied?: number;
  /** Virtual: grandTotalRefund − creditApplied (supplier_credit only, else undefined). */
  readonly remainingCredit?: number;

  /**
   * STATUS MILESTONES. When the return first reached each stage.
   *
   * The admin may jump straight from draft to delivered or completed, so a
   * skipped stage is BACKFILLED with the same timestamp: a return cannot be
   * completed without having been shipped and delivered, and leaving the
   * earlier dates empty would break any "days in transit" reporting. The
   * precision is therefore only as good as how promptly the admin moves the
   * document — which is also true of the status itself.
   *
   * Each is stamped once; re-entering a status never overwrites it.
   */
  shippedAt?: Date;
  deliveredAt?: Date;
  /** When the supplier accepted the return. For supplier_credit returns this is when the credit was granted (FIFO order). */
  completedAt?: Date;
  canceledAt?: Date;

  // Statuses
  /**
   * THE PHYSICAL AND COMMERCIAL LIFE OF THE RETURN - never the money.
   *
   *   draft      being prepared; nothing has moved
   *   shipped    the goods have left our shelf
   *   delivered  the goods have reached the supplier
   *   completed  the supplier has ACCEPTED the claim; what they owe is now
   *              certain, so it is recognised on their balance
   *   canceled   the whole thing is undone and the goods are back
   *
   * Settlement is deliberately a SEPARATE axis, tracked by `refundStatus`
   * (cash arriving) or `creditStatus` (credit being spent). Three reasons the
   * two are not merged into one field:
   *
   *   1. One field cannot express the state returns actually sit in for weeks:
   *      goods delivered and accepted, money not yet paid. That is "concluded"
   *      on one axis and "pending" on the other, simultaneously.
   *   2. `SupplierInvoice` already works this way - `status` (paperwork),
   *      `fulfillmentStatus` (goods) and `paymentStatus` (money) are three
   *      independent fields. A return conflating two of them would be the odd
   *      one out, and would duplicate trackers that already exist here.
   *   3. Querying stays honest: "what am I still owed?" is `refundStatus` /
   *      `creditStatus`, not a scan of this field.
   *
   * So nothing outside `updateReturnStatus` ever writes this. Receiving a
   * refund or spending the last of the credit moves the OTHER status and
   * leaves this one alone: the goods were already accepted, and being paid
   * does not make that more true.
   *
   * `completed` is the recognition point, not a lock. Reaching it writes no
   * FinancialTransaction - it only makes the supplier's obligation certain
   * enough to put on their balance, which is reversible by stepping back.
   * What cannot be stepped back over is money that has MOVED
   * (`creditApplied` / `refundAmountReceived`), because that wrote ledger rows
   * and the ledger is append-only: reverse the row first.
   */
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

/**
 * Tolerance on the over-refund comparison. Both sides are money rounded to
 * 2dp (`billedUnitCostAtReturn` is stored at 4), so a cent of float drift
 * must not read as the supplier being generous.
 */
export const OVER_REFUND_EPSILON = 0.01;

/**
 * IS THIS LINE REFUNDING MORE THAN THE SUPPLIER CHARGED FOR THE GOODS?
 *
 * Measured against `billedUnitCostAtReturn` - the goods charge - and NOT
 * against landed cost. A supplier refunds goods, never the freight you paid
 * to have them delivered; that gap is `unrecoveredInboundFreight` and is
 * already accounted as a loss. Including freight in the ceiling would let a
 * refund quietly exceed the invoice by the freight rate.
 *
 * MISSING AND ZERO ARE DIFFERENT ANSWERS, and collapsing them left a hole.
 *
 *   undefined -> UNKNOWN. The snapshot was never taken: a line written before
 *     `billedUnitCostAtReturn` existed, or one inserted directly. There is no
 *     ceiling to compare against, so the guard stands down. Refusing on an
 *     unknown would block a legitimate return on data that cannot answer the
 *     question - the same reasoning as `deriveClearingStatus` falling back to
 *     `cleared` for an account it cannot resolve rather than guessing
 *     `pending` and hiding the money.
 *
 *   0 -> KNOWN, AND THE CEILING IS ZERO. The supplier charged nothing: a free
 *     sample, a warranty replacement, a 100%-discounted promo line. Sending
 *     those units back entitles us to nothing, because nothing was paid, so
 *     ANY positive refund is money above what they charged and wants the same
 *     acknowledgement as any other over-refund. It is not blocked - a supplier
 *     paying goodwill on a free part is real - it just has to say so, and
 *     `overRefundReason` is then the only record of why cash arrived for goods
 *     that were never billed.
 *
 * Treating 0 as "no basis" meant a free-sample line had NO cap at all, which
 * is the one line where an unexplained refund is least defensible. That
 * distinction is only trustworthy because `SupplierInvoice.items[]
 * .costPriceBeforeTax` now carries `min: 0` in the model as well as in Zod: a
 * zero there means "free", and can no longer be a malformed line that slipped
 * past the validator.
 */
export const isOverRefund = (item: {
  unitRefundAmount?: number;
  billedUnitCostAtReturn?: number;
}): boolean => {
  const billed = item.billedUnitCostAtReturn;
  // Unknown: no snapshot was ever taken. Not the same as a billed cost of 0.
  if (billed === undefined || billed === null || Number.isNaN(Number(billed)))
    return false;
  // Negative is impossible on an invoice line now, but if one ever arrives
  // from old data the honest reading is "unusable", not "ceiling below zero".
  if (Number(billed) < 0) return false;
  return (Number(item.unitRefundAmount) || 0) - Number(billed) >
    OVER_REFUND_EPSILON;
};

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
  // See ISupplierReturnItem.inventoryValueAtShipment. Server-managed only.
  inventoryValueAtShipment: { type: Number, min: 0 },
  // See ISupplierReturnItem.billedUnitCostAtReturn. Server-managed only.
  billedUnitCostAtReturn: { type: Number, min: 0 },
  // See ISupplierReturnItem.inboundFreightPerUnitAtReturn. Server-managed only.
  inboundFreightPerUnitAtReturn: { type: Number, min: 0 },
  reason: {
    type: String,
    enum: SUPPLIER_RETURN_REASONS,
    default: "defective",
  },
  // See ISupplierReturnItem.overRefundReason. Conditionally required by the
  // parent's pre("validate") hook, which is where both figures are visible.
  overRefundReason: { type: String, trim: true },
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

    // Status milestones — see ISupplierReturn.shippedAt. All four must be here:
    // a path declared on the interface but missing from the schema is silently
    // dropped by strict mode.
    shippedAt: { type: Date },
    deliveredAt: { type: Date },
    completedAt: { type: Date },
    canceledAt: { type: Date },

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

// What the returned goods were worth in our books when they shipped. Zero
// until the goods actually leave, and back to zero if a cancellation brings
// them home.
supplierReturnSchema.virtual("returnedInventoryValue").get(function (
  this: ISupplierReturn,
) {
  const total = (this.items || []).reduce(
    (sum, item) => sum + (Number(item.inventoryValueAtShipment) || 0),
    0,
  );
  return Number(total.toFixed(2));
});

// What the supplier originally charged for the goods going back, freight
// excluded. The reference point between our book value and the refund.
supplierReturnSchema.virtual("billedValueReturned").get(function (
  this: ISupplierReturn,
) {
  const total = (this.items || []).reduce(
    (sum, item) =>
      sum +
      (Number(item.quantity) || 0) * (Number(item.billedUnitCostAtReturn) || 0),
    0,
  );
  return Number(total.toFixed(2));
});

// The gross refund agreed, BEFORE any fee. The fees are accounted for
// separately in realReturnCost, so taking grandTotalRefund here instead would
// count them twice.
supplierReturnSchema.virtual("grossRefundAgreed").get(function (
  this: ISupplierReturn,
) {
  const total = (this.items || []).reduce(
    (sum, item) =>
      sum + (Number(item.quantity) || 0) * (Number(item.unitRefundAmount) || 0),
    0,
  );
  return Number(total.toFixed(2));
});

/**
 * What these units cost to LAND on the shelf: the supplier's goods charge plus
 * the inbound freight they absorbed.
 *
 * This, not `billedValueReturned`, is what they entered the WAC pool at —
 * receipts move WAC by `receivedLineValue()`, which is base cost times
 * quantity PLUS `shippingAbsorbed`. So this is the only basis a book value can
 * honestly be compared against; comparing WAC against the goods charge alone
 * measures landed against unlanded and silently folds the freight into what is
 * supposed to be a pure price-drift figure.
 */
supplierReturnSchema.virtual("landedValueReturned").get(function (
  this: ISupplierReturn,
) {
  return Number(
    (this.billedValueReturned + this.unrecoveredInboundFreight).toFixed(2),
  );
});

/**
 * THE COSTING VARIANCE — and why it is not a loss.
 *
 *   costingVariance = what the goods were worth to us   (WAC, landed)
 *                   - what THESE units cost to land     (landed)
 *
 * Like against like: both sides include freight, so what is left is purely the
 * average having moved between the purchase and the return.
 *
 * Buy 10 at 10 + 1.50 freight (landed 11.50), later 10 at 14 + 1.50 (landed
 * 15.50), and the pool averages 13.50. Send 5 of the first batch back and 67.50
 * of asset leaves although those units landed at 57.50. The 10 difference is
 * exactly 5 x (13.50 - 11.50): the drift, surfacing because the goods left. It
 * is not money anyone kept and nobody did anything wrong.
 *
 *   negative -> the product has got CHEAPER since; the units left carrying
 *               less than they landed at
 *   positive -> the product has got DEARER since; the units left carrying more
 *
 * It is zero whenever the product has not been re-bought at a different price,
 * which is the test that the basis is right. Measured against the goods charge
 * instead it would read 17.50 here and 7.50 on a product whose price never
 * moved at all — the inbound freight masquerading as price drift, and
 * double-reported, since the freight is already a term of its own in
 * `realReturnCost`.
 *
 * A persistently large figure says something real but different: purchase
 * prices are moving fast, or returns are concentrated in lines bought at an
 * unrepresentative price. Read it as a costing diagnostic, never as a cost.
 *
 * Null until the goods have shipped — before that nothing has left the pool,
 * so there is no book value to compare.
 */
supplierReturnSchema.virtual("costingVariance").get(function (
  this: ISupplierReturn,
) {
  const bookValue = this.returnedInventoryValue;
  if (!bookValue) return null;
  return Number((bookValue - this.landedValueReturned).toFixed(2));
});

/**
 * THE REFUND SHORTFALL — this one IS a loss.
 *
 *   refundShortfall = what the supplier charged - what they agreed to give back
 *
 * Billed at 10, refunding 9, so 1 a unit stays in their pocket. Unlike the
 * costing variance this is a negotiated outcome, it is cash, and it is worth
 * holding a supplier to account for. Signed: a negative figure means the
 * supplier is refunding MORE than they charged, which happens when a price
 * rise is honoured on a replacement.
 *
 * Available as soon as the return is drafted — no shipment needed, since both
 * sides of it are agreed numbers rather than book values.
 */
supplierReturnSchema.virtual("refundShortfall").get(function (
  this: ISupplierReturn,
) {
  // A canceled return gave nothing back and kept nothing: the agreed refund
  // never happened, so reporting its shortfall as a loss would invent one.
  if (this.returnStatus === "canceled") return 0;
  return Number(
    (this.billedValueReturned - this.grossRefundAgreed).toFixed(2),
  );
});

/**
 * Inbound freight on the units going back. A real, unrecoverable loss: it was
 * capitalized into their cost when they arrived, but a supplier refunds goods,
 * not the cost of having had them delivered. Pay freight on a part that turns
 * out to be defective and that freight is simply spent.
 */
supplierReturnSchema.virtual("unrecoveredInboundFreight").get(function (
  this: ISupplierReturn,
) {
  const total = (this.items || []).reduce(
    (sum, item) =>
      sum +
      (Number(item.quantity) || 0) *
        (Number(item.inboundFreightPerUnitAtReturn) || 0),
    0,
  );
  return Number(total.toFixed(2));
});

/**
 * WHAT THIS RETURN ACTUALLY COST THE BUSINESS.
 *
 *   realReturnCost = refundShortfall            (supplier kept it)
 *                  + unrecoveredInboundFreight  (freight in, spent)
 *                  + totalLineRestockingFees    (per-line penalties)
 *                  + totalRestockingFees        (return-level penalty)
 *                  + returnShippingCost         (freight out)
 *
 * Deliberately EXCLUDES costingVariance. Every term here is money that left
 * the business or never came back; the variance is an artifact of the costing
 * method and adding it would make a return of goods bought cheaply look like a
 * disaster and one bought dearly look like a win. This is the number for "are
 * our returns expensive?"; costingVariance answers a different question.
 *
 * Note it is not `returnedInventoryValue − grandTotalRefund`. That difference
 * is everything mixed together, which is exactly what this replaces. The three
 * terms do account for it exactly, though, which is the proof none of them
 * overlaps and nothing is missing:
 *
 *   returnedInventoryValue − grossRefundAgreed
 *     = costingVariance + unrecoveredInboundFreight + refundShortfall
 *
 * One artifact term, two loss terms. This figure is the loss terms only.
 */
supplierReturnSchema.virtual("realReturnCost").get(function (
  this: ISupplierReturn,
) {
  // Canceled: the goods came back at the value they left with and no refund
  // was taken, so there is nothing to charge the business for. The one thing
  // that may really have been spent is outbound freight on a shipment that
  // was later recalled — rare enough, and still recorded in
  // `returnShippingCost`, that it is not worth muddying this figure for.
  if (this.returnStatus === "canceled") return 0;
  const total =
    this.refundShortfall +
    this.unrecoveredInboundFreight +
    this.totalLineRestockingFees +
    (Number(this.totalRestockingFees) || 0) +
    (Number(this.returnShippingCost) || 0);
  return Number(total.toFixed(2));
});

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
  /**
   * THE SOFT CAP ON `unitRefundAmount`. Enforced here as well as in the
   * controller for the same reason the tender/account pairing is: a script, a
   * backfill or a future import writing a return directly would sail straight
   * past the controller, and this is the field that silently corrupts a
   * supplier balance. The model is the floor, the controller is the courtesy -
   * it refuses earlier and names the product.
   *
   * Only the DANGEROUS direction is enforced here. A reason left on a line
   * that no longer over-refunds is merely stale - misleading, not corrupting -
   * and the controller clears it rather than refusing, because the admin
   * lowering the figure IS the removal. Having the model refuse it too would
   * make a direct write fail on something cosmetic, and would put the two
   * layers in disagreement about the same field.
   */
  (this.items || []).forEach((item, i) => {
    if (!isOverRefund(item)) return;
    if ((item.overRefundReason || "").trim()) return;
    this.invalidate(
      `items.${i}.overRefundReason`,
      `This line refunds ${item.unitRefundAmount} per unit against a billed cost of ${item.billedUnitCostAtReturn}. That is allowed, but say why (overRefundReason) - a refund above what the supplier charged is a receivable on their balance, and it cannot be told from a mistyped amount by the numbers alone.`,
      item.unitRefundAmount,
    );
  });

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

// Serves the INVOICE return limit in createSupplierReturn /
// updateSupplierReturn: every non-canceled return against one invoice. The
// trailing item fields let the quantity tally be read straight from the index.
supplierReturnSchema.index({
  originalInvoice: 1,
  returnStatus: 1,
  "items.invoiceItemId": 1,
  "items.quantity": 1,
});

// Serves the SHELF return limit: units held by returns still in draft, across
// every invoice, for the products in the request.
supplierReturnSchema.index({
  returnStatus: 1,
  "items.product": 1,
  "items.quantity": 1,
});

// supplierReturnSchema.pre("findOneAndDelete", async function (next:NextFunction) {})
export const SupplierReturn = mongoose.model<ISupplierReturn>(
  MODEL_NAMES.SUPPLIER_RETURN,
  supplierReturnSchema,
);
