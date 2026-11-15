import mongoose, { Schema, Document } from "mongoose";
import { MODEL_NAMES, ReferenceType } from "../@types/modelNames";

/**
 * WHAT A FINANCIAL TRANSACTION IS
 * -------------------------------
 * One row = one SETTLEMENT event against a document (an invoice, a debit
 * note, a supplier return, a service ticket). `paymentMethod` says whether
 * that settlement actually moved money:
 *
 *   - CASH_PAYMENT_METHODS   -> real money in/out. These are the only rows a
 *                               cash-flow / bank-reconciliation report may sum.
 *   - "supplier_credit"      -> NO cash moved. Store credit (from a supplier
 *                               return or a credit note) was spent to settle an
 *                               invoice. `appliedCreditDocumentType/Id` MUST
 *                               say which credit document was drawn down.
 *   - "write_off"            -> NO cash moved. A small balance was forgiven to
 *                               close a document.
 *
 * NOT recorded here: creating store credit (a completed supplier_credit
 * return or a new credit note). That's an asset, not a settlement — the
 * return/note document is the record. It reaches the ledger later, when it is
 * spent.
 *
 * Debit notes are not a payment method: they increase what we owe and are
 * PAID with one of the methods below.
 */
export const FINANCIAL_PAYMENT_METHODS = [
  "cash",
  "bank_transfer",
  "credit_card",
  "cheque",
  "stripe",
  "supplier_credit", // Spending store credit (a SupplierReturn or credit DebitCreditNote)
  "write_off", // Small balance forgiven to close a document (accounting only)
] as const;

export type FinancialPaymentMethod = (typeof FINANCIAL_PAYMENT_METHODS)[number];

/** Methods where money actually changes hands. Use these for any cash report. */
export const CASH_PAYMENT_METHODS = [
  "cash",
  "bank_transfer",
  "credit_card",
  "cheque",
  "stripe",
] as const satisfies readonly FinancialPaymentMethod[];

/** Methods that settle a document without moving money. */
export const NON_CASH_PAYMENT_METHODS = [
  "supplier_credit",
  "write_off",
] as const satisfies readonly FinancialPaymentMethod[];

export type CashPaymentMethod = (typeof CASH_PAYMENT_METHODS)[number];

export const isCashPaymentMethod = (
  method: string,
): method is CashPaymentMethod =>
  (CASH_PAYMENT_METHODS as readonly string[]).includes(method);

/**
 * - income      money IN from a customer (service payments, parts sold)
 * - expense     money OUT to settle something we owe (supplier invoice, debit note)
 * - refund_in   money coming BACK to us — reversal of a purchase (supplier refund).
 *               NOT income: it must not inflate revenue.
 * - refund_out  money going BACK to a customer — reversal of a sale.
 */
export const TRANSACTION_TYPES = [
  "income",
  "expense",
  "refund_in",
  "refund_out",
] as const;

export type TransactionType = (typeof TRANSACTION_TYPES)[number];

/** The only document types store credit can be drawn from. */
export const CREDIT_DOCUMENT_TYPES = [
  MODEL_NAMES.DEBIT_CREDIT_NOTE,
  MODEL_NAMES.SUPPLIER_RETURN,
] as const;
export type CreditDocumentType = (typeof CREDIT_DOCUMENT_TYPES)[number];

export interface IFinancialTransaction extends Document {
  transactionType: TransactionType;
  amount: number;
  paymentMethod: FinancialPaymentMethod;
  referenceType: ReferenceType; // The document being SETTLED (invoice, note, return, service)
  referenceId: mongoose.Types.ObjectId;

  // ---> STORE CREDIT <---
  // Only for paymentMethod === "supplier_credit": the credit document the
  // value was DRAWN FROM. referenceId is what it was spent ON.
  appliedCreditDocumentType?: CreditDocumentType;
  appliedCreditDocumentId?: mongoose.Types.ObjectId;
  /**
   * REVERSAL LINK. The ledger is append-only: a mistake is never deleted or
   * edited, it is cancelled by a mirror row.
   *
   *  - on the mirror row: `reversalOf` points at the row being cancelled.
   *  - on the original:   `reversedByTransaction` points at the mirror row,
   *    which is also what stops it being reversed twice.
   *
   * See `reverseFinancialTransaction`.
   */
  reversalOf?: mongoose.Types.ObjectId;
  reversedByTransaction?: mongoose.Types.ObjectId;

  description: string;
  transactionDate: Date; // I can't think of a use case for this property, the createdAt timestamp is enough to know when the transaction was recorded. But it's here in case we need it for some reason.
  notes: string;
  recordedBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const financialTransactionSchema = new Schema<IFinancialTransaction>(
  {
    transactionType: {
      type: String,
      enum: Object.values(TRANSACTION_TYPES),
      required: true,
    },
    amount: { type: Number, required: true, min: 0.01 },
    paymentMethod: {
      type: String,
      enum: Object.values(FINANCIAL_PAYMENT_METHODS),
      required: true,
    },
    referenceType: {
      type: String,
      // This automatically extracts all the string values from your constants object
      // ["financialTransaction", "supplier", "supplierReturn", ...]
      enum: Object.values(MODEL_NAMES),
      required: true,
    },
    referenceId: {
      type: Schema.Types.ObjectId,
      required: true,
      refPath: "referenceType", // This is the Mongoose magic!
    },

    // ---> NEW ERP FIELDS FOR STORE CREDIT LOGIC <---
    appliedCreditDocumentType: {
      type: String,
      // You can pay using a (credit) DebitCreditNote OR a SupplierReturn
      enum: CREDIT_DOCUMENT_TYPES,
      // Required exactly when paying with store credit, so every credit spend
      // is traceable to the document it came from.
      required: function (this: IFinancialTransaction) {
        return this.paymentMethod === "supplier_credit";
      },
    },
    appliedCreditDocumentId: {
      type: Schema.Types.ObjectId,
      refPath: "appliedCreditDocumentType",
      required: function (this: IFinancialTransaction) {
        return this.paymentMethod === "supplier_credit";
      },
    },

    // Reversal links — see IFinancialTransaction.reversalOf.
    reversalOf: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.FINANCIAL_TRANSACTION,
    },
    reversedByTransaction: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.FINANCIAL_TRANSACTION,
    },

    description: { type: String },
    notes: { type: String, trim: true }, // Was declared on the interface but missing here, so strict mode dropped it
    transactionDate: { type: Date, default: Date.now },
    recordedBy: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.USERS,
      required: true,
    },
  },
  { timestamps: true },
);

// Serves reopenShortClosedItem and reverseFinancialTransaction: the live
// (unreversed) rows that drew on one credit document. Without it this is a
// collection scan over the whole ledger, which only grows.
financialTransactionSchema.index({
  appliedCreditDocumentId: 1,
  reversedByTransaction: 1,
});

// Serves "what settled this document?" - the ledger view of one invoice,
// return or note.
financialTransactionSchema.index({ referenceType: 1, referenceId: 1 });

export const FinancialTransaction = mongoose.model<IFinancialTransaction>(
  MODEL_NAMES.FINANCIAL_TRANSACTION,
  financialTransactionSchema,
);
