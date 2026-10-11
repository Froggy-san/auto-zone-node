import z from "zod";
import { CASH_PAYMENT_METHODS } from "../models/financialTransaction.model";
import { CASH_REFUND_METHODS } from "../models/supplierReturn.model";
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

export const supplierPaymentSchema = z.object({
  amount: moneyAmount,
  // "supplier_credit" draws FIFO from the supplier's credit documents; the
  // server decides which ones, so the client never sends a document id.
  paymentMethod: z.enum(SUPPLIER_INVOICE_PAYMENT_METHODS),
  notes: z.string().trim().optional(),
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
