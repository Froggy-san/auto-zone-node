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

/**
 * THE VALUE DATE: when the money moved as far as the counterparty is
 * concerned, which is not when the row was typed. A transfer made on the 30th
 * and entered on the 2nd belongs to the month it happened, or every period
 * figure and the bank disagree. Same idea as `Service.serviceDate`, which is
 * already commented "the business date (can be backdated)".
 *
 * Omitted means today, so a same-day entry needs no thought.
 *
 * Both guards are here rather than on the model because the payload can
 * answer them ALONE - no document, no session - which is the division
 * `assertQuantityFitsUnit` draws from the other side.
 *
 * NOT IN THE FUTURE, because money that has not moved cannot be reconciled
 * against anything; a minute of slack absorbs a client clock that runs fast.
 * The refine runs per request on purpose - `.max(new Date())` would freeze the
 * ceiling at the moment the server booted and reject every payment after it.
 *
 * NOT BEFORE 2000, which is a typo guard: a mistyped year ("0226-11-30") is
 * otherwise accepted in silence and files the payment eighteen centuries from
 * the period it belongs to, where no report will ever show it again.
 */
const valueDate = z.coerce
  .date({
    // Without this, an unparseable string coerces to an Invalid Date and Zod
    // reports "expected date, received Date", which tells the admin nothing.
    error:
      "That transaction date could not be read - send a date like 2026-11-30",
  })
  .refine((d) => d.getTime() <= Date.now() + 60_000, {
    message:
      "The transaction date cannot be in the future - record the payment when the money actually moves",
  })
  .refine((d) => d.getFullYear() >= 2000, {
    message: "That transaction date looks mistyped - it is before the year 2000",
  })
  .optional();

/**
 * A REPORTING DATE BOUND. Looser than `valueDate`: a report may be asked for
 * a range that runs into the future (it simply returns nothing), so there is
 * no future ceiling here - only the same pre-2000 typo guard, because
 * `0226-01-01` is otherwise accepted in silence and the report comes back
 * empty for a reason nobody can see.
 *
 * `to` is INCLUSIVE to the end of the day. A bare `2026-11-30` parses to
 * midnight, so a payment entered at 14:00 that day would fall outside a range
 * the admin believes ends on the 30th - the single most common off-by-one in
 * period reporting. A value that carries no time component is pushed to
 * 23:59:59.999; one that does is respected as given.
 */
const dateBound = (endOfDay: boolean) =>
  z.preprocess(
    (val) => {
      if (typeof val !== "string") return val;
      const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(val.trim());
      if (!dateOnly) return val;
      return endOfDay ? `${val.trim()}T23:59:59.999` : `${val.trim()}T00:00:00.000`;
    },
    z.coerce
      .date({
        error: "That date could not be read - send a date like 2026-11-30",
      })
      .refine((d) => d.getFullYear() >= 2000, {
        message: "That date looks mistyped - it is before the year 2000",
      }),
  );

/**
 * GET /financialTransactions/summary
 *
 * Both bounds are optional: the default period is the current calendar month,
 * which is what a cash report is asked for most of the time.
 *
 * NOTE for the controller: `validate` deliberately does not write back onto
 * `req.query` (Express 5 makes it read-only), so the COERCED dates never reach
 * the handler through the request. The handler re-parses `req.query` with this
 * same schema rather than coercing by hand - one set of rules, applied twice,
 * instead of two sets that can drift.
 */
export const financialSummarySchema = z.object({
  query: z
    .object({
      from: dateBound(false).optional(),
      to: dateBound(true).optional(),
    })
    .refine((q) => !q.from || !q.to || q.from <= q.to, {
      message: "`from` is after `to` - the period runs backwards",
      path: ["from"],
    }),
});

export type FinancialSummaryQuery = z.infer<
  typeof financialSummarySchema
>["query"];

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
  /** When the money moved. Defaults to now. See `valueDate` above. */
  transactionDate: valueDate,
  /**
   * WHICH ACCOUNT RECEIVED OR PAID THE MONEY - the till, a bank account, a
   * provider's balance. See `FinancialAccount`.
   *
   * Optional HERE and required by the MODEL wherever cash moved, the same
   * division as `externalReference` on a cheque and for the same reason: the
   * payment method is chosen per line, so one `paySupplierInvoice` request
   * can carry a cheque line that needs an account and a store-credit line
   * that must not have one. Zod can only see the shape; the model can see
   * the method it belongs to.
   *
   * That the account EXISTS, is active, and is a kind this tender can
   * actually land in are all controller checks, because they need the
   * account document - the same reasoning as `assertQuantityFitsUnit`.
   */
  account: objectIdSchema.optional(),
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
    // No reference or fee - nothing moved and no bank was involved - but a
    // write-off still has a date, and backdating one into the period being
    // closed is ordinary month-end work.
    transactionDate: valueDate,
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
    // A reversal is its OWN event with its own value date, and it is not the
    // original's: a cheque written on the 1st that the bank returns on the
    // 12th un-pays the invoice on the 12th. Reversing a November payment in
    // December is a December movement, so this defaults to now and is never
    // copied from the row being reversed.
    transactionDate: valueDate,
  }),
});

/**
 * CLEARING. A row is recorded when the money moves commercially; these say
 * what the bank did afterwards. Neither takes an amount or a method - a
 * clearing event is a statement ABOUT an existing row, and anything else it
 * could carry would be an edit of an append-only row by another name.
 */
export const markTransactionClearedSchema = z.object({
  params: z.object({
    transactionId: objectIdSchema,
  }),
  body: z.object({
    // When the BANK settled it, which is not today when the admin is working
    // through last week's statement. Defaults to now.
    clearedAt: valueDate,
  }),
});

export const markTransactionBouncedSchema = z.object({
  params: z.object({
    transactionId: objectIdSchema,
  }),
  body: z.object({
    notes: z.string().trim().max(500).optional(),
    // The day the bank RETURNED it, which becomes the reversal's value date -
    // a cheque written on the 1st and bounced on the 12th was genuinely paid
    // for eleven days, and both halves must not land in one period.
    transactionDate: valueDate,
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

export type MarkTransactionClearedInput = z.infer<
  typeof markTransactionClearedSchema
>["body"];

export type MarkTransactionBouncedInput = z.infer<
  typeof markTransactionBouncedSchema
>["body"];
