import z from "zod";
import { CASH_PAYMENT_METHODS } from "../models/financialTransaction.model";
import {
  CASH_REFUND_METHODS,
  SUPPLIER_REFUND_METHODS,
} from "../models/supplierReturn.model";
import { objectIdSchema } from "./commen";

// Methods allowed when paying a supplier invoice: real money, or store credit.
// "write_off" is excluded; it's an accounting adjustment with its own endpoint.
const SUPPLIER_INVOICE_PAYMENT_METHODS = [
  ...CASH_PAYMENT_METHODS,
  "supplier_credit",
] as const;

// Money must be positive. It is rounded to cents server side.
const moneyAmount = z.coerce
  .number()
  .positive({ message: "The amount must be greater than 0" });

/**
 * SETTLEMENT DETAIL, shared by every endpoint that records money moving.
 *
 * All optional here, on purpose: whether a reference is REQUIRED depends on
 * the payment method, and the method is chosen per payment line (an invoice
 * can be settled part by cheque and part by store credit in one request), so
 * the rule lives on the model where it can see the method it belongs to. Zod
 * checks the shape; the schema checks the pairing. Same division as
 * `assertQuantityFitsUnit`, which needs the product document to decide.
 */
/**
 * A blank or whitespace-only string is an untouched form field, not a value:
 * map it to undefined so nothing is stored. Without this, `""` passes
 * `z.string()` happily and reaches the database as a present-but-empty value -
 * which on `processorTransactionId` is indexed by the UNIQUE sparse index, so
 * the second payment sent that way is rejected as a duplicate charge that
 * never existed. A 400 would be the wrong answer too: the field is optional,
 * and an empty input means the admin left it alone.
 *
 * Same shape as `booleanish` in the product validator - preprocess, because
 * the fix has to happen before the string rules run.
 */
const optionalReference = z.preprocess(
  (val) => (typeof val === "string" && val.trim() === "" ? undefined : val),
  z.string().trim().max(120).optional(),
);

const settlementDetailFields = {
  /**
   * The bank's reference, the cheque number, the transfer confirmation code -
   * whatever the statement will show. REQUIRED BY THE MODEL for `cheque`.
   */
  externalReference: optionalReference,
  /**
   * The processor's own id for the charge. Normally filled in by a card or
   * Stripe integration rather than typed; accepted here so a payment taken on
   * a terminal can be keyed in with the slip's transaction id.
   */
  processorTransactionId: optionalReference,
  /**
   * The fee WE bore to move this money - a card percentage, a wire charge, a
   * cheque handling fee. Never the counterparty's own bank charges, which were
   * never our money.
   *
   * `amount` stays the figure that SETTLES the document either way; this only
   * records that the bank moved by something else. Which direction it moves in
   * depends on whether the money came in or went out - see the
   * `netCashAmount` virtual. The model refuses it on store credit and
   * write-offs, where no bank account is involved.
   */
  settlementFee: z.coerce.number().min(0).optional(),
};

export const supplierPaymentSchema = z.object({
  amount: moneyAmount,
  // "supplier_credit" draws FIFO from the supplier's credit documents; the
  // server decides which ones, so the client never sends a document id.
  paymentMethod: z.enum(SUPPLIER_INVOICE_PAYMENT_METHODS),
  notes: z.string().trim().optional(),
  ...settlementDetailFields,
});

export const receiveSupplierRefundSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    amount: moneyAmount,
    // Optional: how the money actually arrived. Defaults to the return's
    // own refundMethod. Cash-like only; store credit is never "received".
    refundMethod: z.enum(CASH_REFUND_METHODS).optional(),
    notes: z.string().trim().optional(),
    ...settlementDetailFields,
  }),
});

// Cash arriving against a credit note the supplier agreed to pay back.
export const receiveCreditNoteRefundSchema = z.object({
  params: z.object({
    noteId: objectIdSchema,
  }),
  body: z.object({
    amount: moneyAmount,
    // Optional: how the money actually arrived. Defaults to what the note
    // says was agreed. Cash-like only, since store credit is spent, not paid.
    refundMethod: z.enum(CASH_REFUND_METHODS).optional(),
    notes: z.string().trim().optional(),
    ...settlementDetailFields,
  }),
});

// A customer paying, or being refunded on, a service ticket. The controller
// also rejects non-cash methods: store credit is a supplier-side concept.
export const servicePaymentSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    amount: moneyAmount,
    paymentMethod: z.enum(CASH_PAYMENT_METHODS),
    notes: z.string().trim().optional(),
    ...settlementDetailFields,
  }),
});

// Paying a debit note: money the garage owes on top of an invoice. Cash, or
// store credit drawn FIFO from the supplier's credit documents.
export const payDebitNoteSchema = z.object({
  params: z.object({
    noteId: objectIdSchema,
  }),
  body: z.object({
    amount: moneyAmount,
    paymentMethod: z.enum(SUPPLIER_INVOICE_PAYMENT_METHODS),
    notes: z.string().trim().optional(),
    ...settlementDetailFields,
  }),
});

// Forgiving a tiny leftover invoice balance. No amount: the server uses the
// exact outstanding figure, capped by MAX_WRITE_OFF_LIMIT.
export const writeOffSupplierInvoiceSchema = z.object({
  params: z.object({
    invoiceId: objectIdSchema,
  }),
  body: z.object({
    notes: z.string().trim().max(500).optional(),
  }),
});

// Cancelling a ledger row. No amount or target: a reversal always mirrors the
// original exactly, which is the point.
export const reverseFinancialTransactionSchema = z.object({
  params: z.object({
    transactionId: objectIdSchema,
  }),
  body: z.object({
    notes: z.string().trim().max(500).optional(),
  }),
});

// Correcting how a credit note will be made good. The only field on a note
// that may change after creation; see the controller for why.
export const updateCreditNoteRefundMethodSchema = z.object({
  params: z.object({
    noteId: objectIdSchema,
  }),
  body: z.object({
    refundMethod: z.enum(SUPPLIER_REFUND_METHODS),
  }),
});

export const paySupplierInvoiceSchema = z.object({
  params: z.object({
    invoiceId: objectIdSchema,
  }),
  body: z.object({
    payments: z.preprocess(
      (val) => {
        if (typeof val === "string") return JSON.parse(val);
        return val;
      },
      z.array(supplierPaymentSchema).min(1, {
        message: "At least one payment line is required to pay an invoice",
      }),
    ),
  }),
});

export type PaySupplierInvoiceInput = z.infer<
  typeof paySupplierInvoiceSchema
>["body"];

export type ReceiveSupplierRefundInput = z.infer<
  typeof receiveSupplierRefundSchema
>["body"];

export type ReceiveCreditNoteRefundInput = z.infer<
  typeof receiveCreditNoteRefundSchema
>["body"];

export type UpdateCreditNoteRefundMethodInput = z.infer<
  typeof updateCreditNoteRefundMethodSchema
>["body"];

export type PayDebitNoteInput = z.infer<typeof payDebitNoteSchema>["body"];

export type WriteOffSupplierInvoiceInput = z.infer<
  typeof writeOffSupplierInvoiceSchema
>["body"];

export type ReverseFinancialTransactionInput = z.infer<
  typeof reverseFinancialTransactionSchema
>["body"];
