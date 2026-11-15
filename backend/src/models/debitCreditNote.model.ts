import mongoose, { Schema, Document, Types } from "mongoose";
import { Counter } from "./counter.model";
import { MODEL_NAMES } from "../@types/modelNames";
import {
  SUPPLIER_REFUND_METHODS,
  SupplierRefundMethod,
} from "./supplierReturn.model";

/**
 * Settlement lifecycle of a note. The same enum serves both note types:
 *   - DEBIT note  (we owe the supplier more):  "settled" = we've paid it off.
 *   - CREDIT note (the supplier owes us):      "settled" = we've spent all of it
 *                                                 as store credit on invoices.
 * `refunded_in_cash` is for a credit note the supplier paid back in cash
 * instead of letting us spend it.
 *
 * `voided` is for a note RAISED IN ERROR - the event it describes never
 * happened. It is terminal, excluded from every balance, and the note is kept
 * rather than deleted because `noteNumber` comes from a counter: deleting one
 * leaves a gap in a numbered sequence issued against a supplier, which is
 * precisely what an audit looks for. A voided note says "this number exists,
 * and it is void". Only a note with nothing settled against it can be voided;
 * a note that was acted on is corrected by raising another against it.
 *
 * Status is DERIVED from `amountSettled` in the pre("validate") hook — never
 * set it by hand; bump `amountSettled` and save. The two terminal statuses are
 * the exception and are set explicitly.
 */
export const NOTE_SETTLEMENT_STATUSES = [
  "open",
  "partially_settled",
  "settled",
  "refunded_in_cash",
  "voided",
] as const;
export type NoteSettlementStatus = (typeof NOTE_SETTLEMENT_STATUSES)[number];

export const NOTE_TYPES = ["debit", "credit"] as const;
export type NoteType = (typeof NOTE_TYPES)[number];

//! This schema is for both debit and credit notes. The 'type' field will distinguish between the two.
//! It's used to adjust the cost of items on a supplier invoice, either increasing (debit) or decreasing (credit) the total amount owed to the supplier.
//! The original invoice's grandTotal is NEVER changed after approval — the note carries the difference.
export interface IDebitCreditNote extends Document {
  noteNumber: string; // e.g., "CN-2026-0004" or "DN-2026-0011"
  type: NoteType;
  supplier: Types.ObjectId;
  referenceInvoice: Types.ObjectId; // The closed invoice this note is fixing

  // The itemized proof for the supplier
  items: {
    invoiceItemId: Types.ObjectId; // The specific item on the original invoice,
    product: Types.ObjectId;
    quantityAffected: number;
    oldNetUnitCost: number;
    newNetUnitCost: number;
    differencePerUnit: number; // positive or negative
    lineTotalDifference: number;
  }[];

  totalAmount: number; // The absolute value of the note (e.g., $50)

  /**
   * How much of `totalAmount` has been settled so far.
   *   - DEBIT note:  sum of payments made against it.
   *   - CREDIT note: sum of store credit spent from it on invoices.
   * Each unit of this is backed by a FinancialTransaction row that points at
   * this note (as `referenceId` for a debit-note payment, or as
   * `appliedCreditDocumentId` when the credit was spent).
   */
  amountSettled: number;
  readonly remainingAmount: number; // Virtual: totalAmount − amountSettled

  /**
   * CREDIT NOTES ONLY: how the supplier is going to make the remaining value
   * good. Same vocabulary a SupplierReturn uses.
   *
   *  - "supplier_credit" (default): the remainder is spendable store credit.
   *    It counts toward `Supplier.availableStoreCredit` and can be drawn by
   *    `paySupplierInvoice`.
   *  - cash-like (cash / bank_transfer / stripe): the supplier is paying it
   *    back instead. The remainder is deliberately NOT counted as store credit
   *    (you cannot spend money that has not arrived) and is recorded by
   *    `receiveCreditNoteRefund` when it does.
   *
   * Cleared on debit notes, which are money the garage owes: there is nothing
   * for the supplier to make good, so the field would be meaningless.
   */
  refundMethod?: SupplierRefundMethod;

  status: NoteSettlementStatus;

  reason: string;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const debitCreditNoteSchema = new Schema<IDebitCreditNote>(
  {
    noteNumber: {
      type: String,
      required: true,
      unique: true,
    },
    type: {
      type: String,
      enum: NOTE_TYPES,
      required: true,
    },
    supplier: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.SUPPLIER,
      required: true,
    },
    referenceInvoice: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.SUPPLIER_INVOICE,
      required: true,
    },
    items: [
      {
        invoiceItemId: {
          type: Schema.Types.ObjectId,
          required: true,
        },
        product: {
          type: Schema.Types.ObjectId,
          ref: MODEL_NAMES.PRODUCT,
          required: true,
        },
        quantityAffected: { type: Number, required: true },
        oldNetUnitCost: { type: Number, required: true },
        newNetUnitCost: { type: Number, required: true },
        differencePerUnit: { type: Number, required: true },
        lineTotalDifference: { type: Number, required: true },
      },
    ],
    totalAmount: {
      type: Number,
      required: true,
      min: 0, // Always store the absolute value; the 'type' dictates if it's + or -
    },
    amountSettled: {
      type: Number,
      default: 0,
      min: 0,
    },
    // See IDebitCreditNote.refundMethod. Credit notes only.
    refundMethod: {
      type: String,
      enum: SUPPLIER_REFUND_METHODS,
      default: "supplier_credit",
    },
    status: {
      type: String,
      enum: NOTE_SETTLEMENT_STATUSES,
      default: "open",
    },
    reason: {
      type: String,
      trim: true,
    },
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

debitCreditNoteSchema.virtual("remainingAmount").get(function (
  this: IDebitCreditNote,
) {
  return Math.max(
    0,
    Number((this.totalAmount - (this.amountSettled || 0)).toFixed(2)),
  );
});

debitCreditNoteSchema.pre("validate", async function () {
  // We removed 'next' entirely. Because this is an async function,
  // Mongoose automatically handles the promise resolution and error catching.

  // 0. refundMethod only means something on a credit note (how the supplier
  //    makes the value good). On a debit note the garage owes the money, so
  //    the default is wiped rather than left to be misread later.
  if (this.type === "debit") {
    this.refundMethod = undefined;
  }

  // 1. Settlement status is derived, never set by hand.
  //    `refunded_in_cash` and `voided` are terminal and set explicitly, so
  //    leave them alone - re-deriving would reopen a note that is finished.
  if (this.status !== "refunded_in_cash" && this.status !== "voided") {
    const settled = this.amountSettled || 0;

    if (settled - this.totalAmount > 0.01) {
      this.invalidate(
        "amountSettled",
        "Amount settled cannot exceed the note's total amount.",
      );
    }

    if (settled <= 0) {
      this.status = "open";
    } else if (settled >= this.totalAmount - 0.01) {
      this.status = "settled";
    } else {
      this.status = "partially_settled";
    }
  }

  // 2. Document numbering
  if (this.isNew && !this.noteNumber) {
    const currentYear = new Date().getFullYear();
    const counterName = `noteNumber_${currentYear}`;
    const session = this.$session();

    const counter = await Counter.findByIdAndUpdate(
      counterName,
      { $inc: { seq: 1 } },
      { new: true, upsert: true, session },
    );

    if (counter) {
      const formattedSeq = counter.seq.toString().padStart(4, "0");
      this.noteNumber = `${this.type === "credit" ? "CN" : "DN"}-${currentYear}-${formattedSeq}`;
    }
  }
});

// Serves supplierBalance.service: sum this supplier's UNSETTLED notes.
// Settled / refunded_in_cash notes never enter the scan.
debitCreditNoteSchema.index({
  supplier: 1,
  status: 1,
  type: 1,
  totalAmount: 1,
  amountSettled: 1,
});

export const DebitCreditNote = mongoose.model<IDebitCreditNote>(
  MODEL_NAMES.DEBIT_CREDIT_NOTE,
  debitCreditNoteSchema,
);
