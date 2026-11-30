/**
 * FINANCIAL TRANSACTIONS (the ledger)
 * ===================================
 * One FinancialTransaction row = one SETTLEMENT against a document. See the
 * header of financialTransaction.model.ts for the full rules; in short:
 *
 *   - Paying a supplier invoice        -> "expense", one row per payment line
 *                                         (and one row per credit document drawn)
 *   - Receiving a CASH supplier refund -> "refund_in" (NOT "income")
 *   - Store credit being CREATED       -> no row (the return / credit note is the record)
 *   - Store credit being SPENT         -> "expense" with paymentMethod "supplier_credit"
 *                                         and appliedCreditDocumentType/Id set
 *   - Customer paying a service ticket -> "income"
 *   - Refunding a customer             -> "refund_out"
 *
 * Every handler responds only AFTER runTransactionWithRetry resolves. Sending
 * the response inside the callback would reply before commit, so a transient
 * commit error would retry the callback and try to send a second response,
 * after the client had already been told a rolled-back write succeeded.
 */
import { Request, Response } from "express";
import { ClientSession, Types } from "mongoose";
import { AppError } from "../utils/appError";
import { MAX_WRITE_OFF_LIMIT } from "../constants";
import { catchAsync } from "../utils/catchAsync";
import { runTransactionWithRetry } from "../utils/transactionRetry";
import { SupplierReturn } from "../models/supplierReturn.model";
import {
  accountKindFitsTender,
  ACCOUNT_KINDS_BY_TENDER,
  FinancialTransaction,
  IFinancialTransaction,
  isCashPaymentMethod,
  TransactionType,
  clearedCashFilter,
  INBOUND_TRANSACTION_TYPES,
  TRANSACTION_TYPES,
  NON_CASH_PAYMENT_METHODS,
} from "../models/financialTransaction.model";
import { FinancialAccount } from "../models/financialAccount.model";
import { MODEL_NAMES } from "../@types/modelNames";
import { SupplierInvoice } from "../models/supplierInvoice.model";
import { determinePaymentStatus } from "./supplierInvoice.controller";
import { Service } from "../models/service.model";
import { getAll, getOne } from "../utils/controllerFactory";
import { Supplier } from "../models/supplier.model";
import { DebitCreditNote } from "../models/debitCreditNote.model";
import {
  MarkTransactionBouncedInput,
  MarkTransactionClearedInput,
  PayDebitNoteInput,
  PaySupplierInvoiceInput,
  ReceiveCreditNoteRefundInput,
  ReceiveSupplierRefundInput,
  ReverseFinancialTransactionInput,
  UpdateCreditNoteRefundMethodInput,
  WriteOffSupplierInvoiceInput,
  financialSummarySchema,
} from "../validators/financialTransaction.validator";
import { formatNumberToFixed } from "../utils/helper";
import {
  allocateSupplierStoreCredit,
  invoiceUnpaidContribution,
  noteContribution,
  returnPendingRefundContribution,
  returnStoreCreditContribution,
  SupplierBalanceDelta,
  syncSupplierBalances,
} from "../services/supplierBalance.service";

const round2 = (n: number) => formatNumberToFixed(n || 0, 2);

// Read-only views of the ledger. Rows are never edited or deleted, so there is
// deliberately no update/delete here — corrections go through
// reverseFinancialTransaction.
/**
 * THE ACCOUNT CHECK, run once per payment line before anything is written.
 *
 * Three questions the payload cannot answer by itself, which is why this is a
 * controller check and not a Zod one - the same division `assertQuantityFitsUnit`
 * draws:
 *
 *  1. DOES IT EXIST. An id that resolves to nothing would store a dangling
 *     ref and produce a row that populates to null - unattributable, which is
 *     the one thing the field exists to prevent.
 *  2. IS IT STILL ACTIVE. A closed bank account or a retired till cannot
 *     receive money today. Closed accounts are kept (their history must
 *     survive, like an archived `Product`), so being listed is not the same
 *     as being usable.
 *  3. CAN THIS TENDER LAND THERE. Physical notes cannot go to a provider, a
 *     cheque cannot go into a till. See `ACCOUNT_KINDS_BY_TENDER`.
 *
 * The refusals name the account and the tender, because "invalid account" in
 * front of an admin who picked it from a dropdown is unactionable.
 *
 * Returns nothing: the model stores the id, and `clearingStatus` is derived
 * from the account by the model's own hook rather than here, so that a row
 * written by a script or a future webhook gets the same treatment.
 */
const assertAccountAcceptsTender = async (
  accountId: Types.ObjectId | string | undefined,
  paymentMethod: string | undefined,
  session: ClientSession,
) => {
  /**
   * No method at all reaches here when a document that should carry one does
   * not - a credit note whose `refundMethod` was never set, say. The model
   * would reject the row a moment later for a missing required field, which
   * is a 500-shaped answer to a 400-shaped problem, so say it plainly.
   */
  if (!paymentMethod) {
    throw new AppError(
      "No payment method was given, and the document being settled does not record one either. Send `refundMethod` or `paymentMethod`.",
      400,
    );
  }

  // Store credit and write-offs move no money. The model refuses an account
  // on those, so there is nothing to look up.
  if (!isCashPaymentMethod(paymentMethod)) return;

  if (!accountId) {
    throw new AppError(
      `A ${paymentMethod} payment has to say which account the money went to or came from. Send \`account\`.`,
      400,
    );
  }

  const account = await FinancialAccount.findById(accountId)
    .select("name kind isActive")
    .session(session)
    .lean();

  if (!account) throw new AppError("That financial account was not found", 404);

  if (!account.isActive) {
    throw new AppError(
      `The account "${account.name}" is closed, so money cannot be recorded against it. Pick an active account, or reopen that one.`,
      400,
    );
  }

  if (!accountKindFitsTender(paymentMethod, account.kind)) {
    const allowed = (ACCOUNT_KINDS_BY_TENDER[paymentMethod] ?? []).join(" or ");
    throw new AppError(
      `A ${paymentMethod} payment cannot land in "${account.name}", which is a ${account.kind} account. It needs ${allowed ? `a ${allowed} account` : "a different kind of account"}.`,
      400,
    );
  }
};

export const getAllFinancialTransactions = getAll(FinancialTransaction);
export const getFinancialTransaction = getOne(FinancialTransaction);

/**
 * THE CASH REPORT. `GET /financialTransactions/summary?from=&to=`
 *
 * Everything underneath this already existed - `clearedCashFilter()`,
 * `netCashAmount`, the two compound indexes - with no endpoint reading it, so
 * none of it was reachable. This is that endpoint, and it answers four
 * different questions that must not be mixed up:
 *
 *   1. CASH FLOW over a period        cut on `transactionDate`
 *   2. POSITION per account           ALL TIME, never a period
 *   3. OUTSTANDING instruments        the bank-reconciliation line
 *   4. NON-CASH settlements           real, but no bank was involved
 *
 * WHY 2 IS NOT PERIOD-SCOPED. "How much is in the till" is not a question
 * about November; it is the sum of everything that ever went in or out. Apply
 * the period filter to it and the figure means "the movement during November",
 * which is already answer 1 - and anyone reading it as a balance would be out
 * by every transaction before the 1st. The period bounds are deliberately
 * ignored here.
 *
 * WHY EVERY CASH FIGURE GOES THROUGH `clearedCashFilter()`. It is exported as
 * a single object precisely so this cannot be half-remembered: filtering on
 * `CASH_PAYMENT_METHODS` alone counts an uncleared cheque as money in the bank
 * from the moment it was typed, and filtering on `clearingStatus` alone counts
 * store credit and write-offs as cash.
 *
 * THE SIGN COMES FROM `transactionType`, NOT FROM `netCashAmount`.
 * `netCashAmount` is a magnitude - `amount - fee` inbound, `amount + fee`
 * outbound - and says nothing about direction. `INBOUND_TRANSACTION_TYPES`
 * (`income`, `refund_in`) is what decides it, the same list
 * `computeNetCashAmount()` branches on, so one convention covers both.
 *
 * REVERSALS NEED NO SPECIAL HANDLING. A mirror row carries the OPPOSITE
 * `transactionType` and the same amount, so a signed sum nets the pair to zero
 * on its own. A bounced cheque nets out twice over: the original is stamped
 * `failed` and the mirror inherits `cheque`, hence `pending`, so
 * `clearedCashFilter()` excludes both - which is right, because that money
 * never touched the bank at all.
 */
export const getFinancialSummary = catchAsync(
  async (req: Request, res: Response) => {
    // `validate` does not write back onto `req.query` - Express 5 makes it a
    // read-only getter - so the coerced dates never arrive through the
    // request. Re-parse with the SAME schema rather than coercing by hand, so
    // there is one set of rules instead of two that can drift. The route still
    // runs `validate` first, so by here this cannot fail.
    const { from: fromInput, to: toInput } = financialSummarySchema.parse({
      query: req.query,
    }).query;

    const now = new Date();
    const from =
      fromInput ?? new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    const to = toInput ?? now;
    const period = { transactionDate: { $gte: from, $lte: to } };

    const inbound = [...INBOUND_TRANSACTION_TYPES];
    /** Signed by direction: inbound adds, outbound subtracts. */
    const signedNet = {
      $sum: {
        $cond: [
          { $in: ["$transactionType", inbound] },
          "$netCashAmount",
          { $multiply: ["$netCashAmount", -1] },
        ],
      },
    };

    const [byType, byAccount, pendingRows, nonCash] = await Promise.all([
      // 1. CASH FLOW over the period, one bucket per transaction type.
      FinancialTransaction.aggregate([
        { $match: { ...clearedCashFilter(), ...period } },
        {
          $group: {
            _id: "$transactionType",
            count: { $sum: 1 },
            settled: { $sum: "$amount" },
            cash: { $sum: "$netCashAmount" },
            fees: { $sum: { $ifNull: ["$settlementFee", 0] } },
          },
        },
      ]),

      // 2. POSITION per account - ALL TIME. See the header.
      FinancialTransaction.aggregate([
        { $match: { ...clearedCashFilter(), account: { $ne: null } } },
        {
          $group: {
            _id: "$account",
            cleared: signedNet,
            movements: { $sum: 1 },
            fees: { $sum: { $ifNull: ["$settlementFee", 0] } },
          },
        },
        {
          $lookup: {
            // Resolved from the model rather than written as a literal, for
            // the reason MODEL_NAMES exists: Mongoose derives the collection
            // name, and guessing it here would be a second source of truth.
            from: FinancialAccount.collection.name,
            localField: "_id",
            foreignField: "_id",
            as: "acc",
          },
        },
        { $unwind: { path: "$acc", preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 0,
            account: "$_id",
            name: "$acc.name",
            kind: "$acc.kind",
            currency: "$acc.currency",
            clearingSource: "$acc.clearingSource",
            isActive: "$acc.isActive",
            clearedBalance: { $round: ["$cleared", 2] },
            movements: 1,
            feesBorne: { $round: ["$fees", 2] },
          },
        },
        { $sort: { kind: 1, name: 1 } },
      ]),

      // 3. OUTSTANDING instruments: recorded, not yet settled at the bank.
      //    Book balance minus these IS the bank balance, which is why they are
      //    listed and not merely counted. Not period-scoped either - a cheque
      //    written in October is still outstanding in November, and a report
      //    that dropped it would reconcile to nothing.
      FinancialTransaction.find({ clearingStatus: "pending" })
        .select(
          "transactionType amount netCashAmount settlementFee paymentMethod externalReference transactionDate referenceType referenceId account reversalOf",
        )
        .populate("account", "name kind")
        .sort({ transactionDate: 1 })
        .lean(),

      // 4. NON-CASH settlements over the period. These settle a document
      //    without a bank being involved, so they are reported APART from the
      //    cash figures rather than folded into them - `amount`, not
      //    `netCashAmount`, since there is no fee and no account.
      FinancialTransaction.aggregate([
        {
          $match: {
            paymentMethod: { $in: [...NON_CASH_PAYMENT_METHODS] },
            ...period,
          },
        },
        {
          $group: {
            _id: "$paymentMethod",
            count: { $sum: 1 },
            total: { $sum: "$amount" },
          },
        },
      ]),
    ]);

    const round2 = (n: number) => Number((n || 0).toFixed(2));
    const bucket = (t: string) => byType.find((b: any) => b._id === t);
    const flow = Object.fromEntries(
      TRANSACTION_TYPES.map((t) => {
        const b = bucket(t);
        return [
          t,
          {
            count: b?.count ?? 0,
            settled: round2(b?.settled ?? 0),
            cash: round2(b?.cash ?? 0),
          },
        ];
      }),
    ) as Record<
      TransactionType,
      { count: number; settled: number; cash: number }
    >;

    const cashIn = inbound.reduce((s, t) => s + flow[t].cash, 0);
    const cashOut = TRANSACTION_TYPES.filter(
      (t) => !inbound.includes(t),
    ).reduce((s, t) => s + flow[t].cash, 0);

    // Signed, so the bank-reconciliation line is a single subtraction:
    // clearedBalance + outstanding.net = what the statement will eventually
    // read. An inbound pending row (the mirror of a bounced cheque) therefore
    // adds back rather than being silently dropped.
    const pendingIn = pendingRows
      .filter((r: any) => inbound.includes(r.transactionType))
      .reduce((s: number, r: any) => s + (r.netCashAmount || 0), 0);
    const pendingOut = pendingRows
      .filter((r: any) => !inbound.includes(r.transactionType))
      .reduce((s: number, r: any) => s + (r.netCashAmount || 0), 0);

    return res.status(200).json({
      status: "success",
      data: {
        period: { from, to },
        cash: {
          in: round2(cashIn),
          out: round2(cashOut),
          net: round2(cashIn - cashOut),
          settlementFees: round2(
            byType.reduce((s: number, b: any) => s + (b.fees || 0), 0),
          ),
          byType: flow,
        },
        accounts: byAccount,
        outstanding: {
          count: pendingRows.length,
          in: round2(pendingIn),
          out: round2(pendingOut),
          net: round2(pendingIn - pendingOut),
          rows: pendingRows.map((r: any) => ({
            ...r,
            // `isReversal` is a virtual, and `.lean()` skips virtuals - so it
            // is computed here. It matters on this list: a pending row that is
            // a reversal is not an instrument we are waiting on, it is one the
            // bank already returned.
            isReversal: Boolean(r.reversalOf),
          })),
        },
        nonCash: Object.fromEntries(
          NON_CASH_PAYMENT_METHODS.map((m) => {
            const b = nonCash.find((x: any) => x._id === m);
            return [
              m,
              { count: b?.count ?? 0, total: round2(b?.total ?? 0) },
            ];
          }),
        ),
      },
    });
  },
);

// ============================================================================
// SUPPLIER SIDE
// ============================================================================

/**
 * Records CASH-LIKE money the supplier sends back for a return.
 *
 * Only for returns whose refundMethod is cash / bank_transfer / stripe.
 * A `supplier_credit` return is never "refunded": it becomes store credit when
 * it is completed (updateReturnStatus) and is consumed by paySupplierInvoice.
 *
 * Accounts payable and store credit are untouched: a cash refund settles the
 * RETURN, not the original invoice, and no credit is involved. What it does
 * reduce is `pendingSupplierRefunds` — the money we were waiting on.
 */
export const receiveSupplierRefund = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params; // The SupplierReturn ID
    const {
      amount,
      refundMethod,
      notes,
      externalReference,
      processorTransactionId,
      account,
      settlementFee,
      transactionDate,
    }: ReceiveSupplierRefundInput = req.body;
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const result = await runTransactionWithRetry(async (session) => {
      // 1. Fetch Return
      const supplierReturn = await SupplierReturn.findById(id).session(session);
      if (!supplierReturn) throw new AppError("Supplier return not found", 404);

      if (supplierReturn.refundMethod === "supplier_credit") {
        throw new AppError(
          `Return ${supplierReturn.returnNumber} is settled as store credit, not cash. Its credit becomes available when the return is completed, and is spent by paying an invoice with "supplier_credit".`,
          400,
        );
      }

      //  Business Logic: Cannot receive refunds for Drafts or Canceled returns
      if (
        supplierReturn.returnStatus === "draft" ||
        supplierReturn.returnStatus === "canceled"
      ) {
        throw new AppError(
          `Cannot process a refund for a return with status: '${supplierReturn.returnStatus}'. The items must be shipped first.`,
          400,
        );
      }

      // 2. Prevent over-refunding (both sides rounded to cents)
      const refundAmount = round2(amount);
      const remainingToRefund = round2(
        supplierReturn.grandTotalRefund -
          (supplierReturn.refundAmountReceived || 0),
      );
      if (refundAmount > remainingToRefund) {
        throw new AppError(
          `Cannot log ${refundAmount}. The supplier only owes you ${remainingToRefund} for this return.`,
          400,
        );
      }

      // The return says how the supplier AGREED to refund; the body may say
      // how the money actually ARRIVED (e.g. agreed cash, paid by bank).
      const actualMethod = refundMethod ?? supplierReturn.refundMethod;
      await assertAccountAcceptsTender(account, actualMethod, session);

      // 3. Log to the ledger. "refund_in", not "income": this reverses a
      //    purchase, so it must not inflate revenue.
      const [transaction] = await FinancialTransaction.create(
        [
          {
            transactionType: "refund_in",
            amount: refundAmount,
            paymentMethod: actualMethod,
            referenceType: MODEL_NAMES.SUPPLIER_RETURN,
            referenceId: supplierReturn._id,
            description: `Refund received for Return ${supplierReturn.returnNumber}.`,
            notes,
            recordedBy: user._id,
            externalReference,
            processorTransactionId,
            account,
            settlementFee,
            transactionDate,
          },
        ],
        { session },
      );

      // 4. Update the return. The model hook derives refundStatus from this.
      const pendingBefore = returnPendingRefundContribution(supplierReturn);
      supplierReturn.refundAmountReceived = round2(
        (supplierReturn.refundAmountReceived || 0) + refundAmount,
      );
      await supplierReturn.save({ session });

      // 5. The money arrived, so it is no longer a receivable.
      await syncSupplierBalances(
        supplierReturn.supplier,
        {
          pendingRefunds:
            returnPendingRefundContribution(supplierReturn) - pendingBefore,
        },
        session,
      );

      return { supplierReturn, transaction };
    });

    return res.status(200).json({
      message: "Refund successfully logged",
      data: result,
    });
  },
);

/**
 * Pays an approved supplier invoice with one or more payment lines, e.g.
 * 300 of store credit + 700 cash.
 *
 * - Cash-like lines: one "expense" ledger row each.
 * - "supplier_credit" lines: the total is drawn FIFO from the supplier's
 *   credit documents (completed supplier_credit returns + open credit notes).
 *   One "expense" row is written PER DOCUMENT drawn, each naming that
 *   document in appliedCreditDocumentType/Id, so every unit of credit spent
 *   is traceable, and each document's creditApplied / amountSettled is bumped.
 *
 * The invoice's grandTotal never changes; only amountPaid does. Credit and
 * cash both count toward amountPaid, which is what lets an invoice reach
 * "paid" after part of it was settled with returned goods.
 */
export const paySupplierInvoice = catchAsync(
  async (req: Request, res: Response) => {
    const { invoiceId } = req.params;
    const { payments }: PaySupplierInvoiceInput = req.body;
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const result = await runTransactionWithRetry(async (session) => {
      // 1. Fetch Invoice
      const invoice =
        await SupplierInvoice.findById(invoiceId).session(session);
      if (!invoice) throw new AppError("Invoice not found", 404);

      // Only an approved invoice is a liability. Paying a draft would record
      // money against a bill the supplier may still change.
      if (invoice.status !== "approved") {
        throw new AppError(
          `Only approved invoices can be paid. This invoice is '${invoice.status}'.`,
          400,
        );
      }

      // 2. Normalize and validate amounts. Everything is rounded to cents
      //    first, so the comparison needs no epsilon.
      const lines = payments.map((p) => ({ ...p, amount: round2(p.amount) }));
      const totalPayment = round2(lines.reduce((sum, p) => sum + p.amount, 0));
      const remainingBalance = round2(
        invoice.grandTotal - (invoice.amountPaid || 0),
      );

      if (totalPayment <= 0) {
        throw new AppError("Total payment must be greater than 0", 400);
      }
      if (totalPayment > remainingBalance) {
        throw new AppError(
          `Cannot pay ${totalPayment}. Remaining balance is only ${remainingBalance}.`,
          400,
        );
      }

      /**
       * PER LINE, because the method is per line. An invoice settled part by
       * cheque out of the current account and part by card into a provider's
       * balance is one request and two accounts, and each pairing has to hold
       * on its own. Checked BEFORE anything is written, so a bad account on
       * the third line does not leave the first two to be rolled back - which
       * the transaction would handle, but a refusal that arrives after the
       * work is a refusal that cost something.
       */
      for (const line of lines) {
        await assertAccountAcceptsTender(line.account, line.paymentMethod, session);
      }

      // Snapshot what this invoice owes BEFORE paying (see supplierBalance.service).
      const unpaidBefore = invoiceUnpaidContribution(invoice);

      // 3. Draw store credit, FIFO across the supplier's credit documents.
      //    Throws "Insufficient supplier credit" if the documents can't cover it.
      const creditLines = lines.filter(
        (p) => p.paymentMethod === "supplier_credit",
      );
      const creditTotal = round2(
        creditLines.reduce((sum, p) => sum + p.amount, 0),
      );
      const creditAllocations = await allocateSupplierStoreCredit(
        invoice.supplierId,
        creditTotal,
        session,
      );

      // 4. Update the invoice (grandTotal untouched; see function docs)
      invoice.amountPaid = round2((invoice.amountPaid || 0) + totalPayment);
      invoice.paymentStatus = determinePaymentStatus(
        invoice.amountPaid,
        invoice.grandTotal,
      );
      await invoice.save({ session });

      // 5. Ledger rows
      const settles = {
        transactionType: "expense" as const,
        referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
        referenceId: invoice._id,
        recordedBy: user._id,
      };

      // Settlement detail is PER LINE, not per request: one invoice can be
      // settled part by cheque and part by transfer, and each half has its own
      // reference on the statement. The credit rows below take none - store
      // credit never appears on a bank statement.
      const cashRows = lines
        .filter((p) => p.paymentMethod !== "supplier_credit")
        .map((p) => ({
          ...settles,
          amount: p.amount,
          paymentMethod: p.paymentMethod,
          description: `Payment applied to invoice ${invoice.invoiceNumber}.`,
          notes: p.notes,
          externalReference: p.externalReference,
          processorTransactionId: p.processorTransactionId,
          // Per line too: a cheque out of the current account and a transfer
          // out of another are one payment request and two accounts.
          account: p.account,
          settlementFee: p.settlementFee,
          transactionDate: p.transactionDate,
        }));

      const creditNotes =
        creditLines
          .map((p) => p.notes)
          .filter(Boolean)
          .join(" ") || undefined;

      const creditRows = creditAllocations.map((a) => ({
        ...settles,
        amount: a.amount,
        paymentMethod: "supplier_credit" as const,
        appliedCreditDocumentType: a.documentType,
        appliedCreditDocumentId: a.documentId,
        description: `Store credit from ${a.documentNumber} applied to invoice ${invoice.invoiceNumber}.`,
        notes: creditNotes,
      }));

      const transactions = await FinancialTransaction.insertMany(
        [...cashRows, ...creditRows],
        { session },
      );

      // 6. Supplier balances: AP drops by what was paid; credit drops by what
      //    was drawn (the allocation already updated the credit documents).
      await syncSupplierBalances(
        invoice.supplierId,
        {
          unpaidInvoices: invoiceUnpaidContribution(invoice) - unpaidBefore,
          storeCredit: -creditTotal,
        },
        session,
      );

      const supplierBalances = await Supplier.findById(invoice.supplierId)
        .select("name totalUnpaidInvoices availableStoreCredit")
        .session(session);

      return { invoice, transactions, creditAllocations, supplierBalances };
    });

    return res.status(200).json({
      message: "Payment(s) successfully applied to invoice",
      data: result,
    });
  },
);

// ============================================================================
// CUSTOMER SIDE (service tickets)
// ============================================================================

export const addServicePayment = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params; // The Service ID
    const {
      amount,
      paymentMethod,
      notes,
      externalReference,
      processorTransactionId,
      account,
      settlementFee,
      transactionDate,
    } = req.body;
    const user = req.user;

    if (!user) throw new AppError("Unauthorized", 401);

    const paymentAmount = Number(amount);
    if (!paymentAmount || paymentAmount <= 0) {
      throw new AppError("Payment amount must be greater than zero", 400);
    }
    // Customers pay with money. Store credit / write-offs are supplier-side concepts.
    if (!isCashPaymentMethod(paymentMethod)) {
      throw new AppError(`Invalid payment method '${paymentMethod}'.`, 400);
    }

    const result = await runTransactionWithRetry(async (session) => {
      // 1. Fetch the Service document
      const serviceTicket = await Service.findById(id).session(session);
      if (!serviceTicket) {
        throw new AppError("Service ticket not found", 404);
      }

      // Optional: Prevent paying if the ticket is canceled/voided
      // if (serviceTicket.serviceStatus === CANCELED_STATUS_ID) { throw Error... }

      // 2. Prevent Over-payment
      const remainingBalance =
        serviceTicket.grandTotal - (serviceTicket.amountReceived || 0);

      // We use a small epsilon (0.01) to avoid floating point math errors
      if (paymentAmount > remainingBalance + 0.01) {
        throw new AppError(
          `Payment amount (${paymentAmount}) exceeds the remaining balance of ${remainingBalance.toFixed(2)}.`,
          400,
        );
      }

      await assertAccountAcceptsTender(account, paymentMethod, session);

      // 3. Create the Financial Ledger Entry (Money IN)
      const [transaction] = await FinancialTransaction.create(
        [
          {
            transactionType: "income", // Inbound money from a customer
            amount: paymentAmount,
            paymentMethod,
            referenceType: MODEL_NAMES.SERVICES,
            referenceId: serviceTicket._id,
            description: `Payment received for Service Ticket`,
            notes,
            recordedBy: user._id,
            externalReference,
            processorTransactionId,
            account,
            settlementFee,
            transactionDate,
          },
        ],
        { session },
      );

      // 4. Update the Service Totals
      serviceTicket.amountReceived =
        (serviceTicket.amountReceived || 0) + paymentAmount;

      // 5. Determine the new Payment Status
      // (This replaces that commented-out pre-save hook in your schema)
      if (serviceTicket.amountReceived >= serviceTicket.grandTotal - 0.01) {
        serviceTicket.paymentStatus = "paid";
      } else if (
        serviceTicket.amountReceived > 0 &&
        serviceTicket.amountReceived < serviceTicket.grandTotal - 0.01
      ) {
        serviceTicket.paymentStatus = "partially-paid";
      } else {
        serviceTicket.paymentStatus = "unpaid";
      }

      await serviceTicket.save({ session });

      return { service: serviceTicket, transaction };
    });

    return res.status(200).json({
      message: "Payment received successfully",
      data: result,
    });
  },
);

export const issueServiceRefund = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params; // Service ID
    const {
      amount,
      paymentMethod,
      notes,
      externalReference,
      processorTransactionId,
      account,
      settlementFee,
      transactionDate,
    } = req.body;
    const user = req.user;

    if (!user) throw new AppError("Unauthorized", 401);

    const amountToRefund = Number(amount);
    if (!amountToRefund || amountToRefund <= 0) {
      throw new AppError("Refund amount must be greater than zero", 400);
    }
    if (!isCashPaymentMethod(paymentMethod)) {
      throw new AppError(`Invalid refund method '${paymentMethod}'.`, 400);
    }

    const result = await runTransactionWithRetry(async (session) => {
      // 1. Fetch the Service document
      const serviceTicket = await Service.findById(id).session(session);
      if (!serviceTicket) {
        throw new AppError("Service ticket not found", 404);
      }

      // 2. Prevent refunding more money than the customer actually paid
      if (amountToRefund > (serviceTicket.amountReceived || 0)) {
        throw new AppError(
          `Cannot refund ${amountToRefund}. The total amount received from this customer is only ${serviceTicket.amountReceived}.`,
          400,
        );
      }

      await assertAccountAcceptsTender(account, paymentMethod, session);

      // 3. Create the Financial Ledger Entry. "refund_out", not "expense":
      //    this reverses a sale, it isn't a cost of running the garage.
      const [transaction] = await FinancialTransaction.create(
        [
          {
            transactionType: "refund_out",
            amount: amountToRefund,
            paymentMethod,
            referenceType: MODEL_NAMES.SERVICES,
            referenceId: serviceTicket._id,
            description: `Partial/Full refund issued for Service Ticket`,
            notes,
            recordedBy: user._id,
            externalReference,
            processorTransactionId,
            account,
            settlementFee,
            transactionDate,
          },
        ],
        { session },
      );

      // 4. Update the Service Totals
      serviceTicket.amountReceived -= amountToRefund;

      // 5. Smart Status Recalculation (The magic for partial refunds)
      // We use a 0.01 epsilon to prevent floating point math errors (e.g., 99.9999 !== 100)
      if (
        serviceTicket.amountReceived <= 0.01 &&
        serviceTicket.grandTotal <= 0.01
      ) {
        // Entire ticket was canceled and all money returned
        serviceTicket.paymentStatus = "refunded";
      } else if (
        serviceTicket.amountReceived >=
        serviceTicket.grandTotal - 0.01
      ) {
        // They are fully paid up on the REMAINING balance
        serviceTicket.paymentStatus = "paid";
      } else if (
        serviceTicket.amountReceived > 0 &&
        serviceTicket.amountReceived < serviceTicket.grandTotal - 0.01
      ) {
        // They got a partial refund but still owe money on the remaining balance
        serviceTicket.paymentStatus = "partially-paid";
      } else {
        serviceTicket.paymentStatus = "unpaid";
      }

      await serviceTicket.save({ session });

      return { service: serviceTicket, transaction };
    });

    return res.status(200).json({
      message: "Refund issued successfully",
      data: result,
    });
  },
);

/**
 * Records CASH the supplier pays back against a CREDIT NOTE.
 *
 * Only for notes whose `refundMethod` is cash-like. A `supplier_credit` note is
 * never "refunded": it is spent on a future invoice through
 * `paySupplierInvoice`, which is a settlement, not a receipt.
 *
 * Accounts payable and store credit are untouched: a cash-refund note was
 * never counted as spendable credit. What it reduces is
 * `pendingSupplierRefunds`, the money we were waiting on.
 */
export const receiveCreditNoteRefund = catchAsync(
  async (req: Request, res: Response) => {
    const { noteId } = req.params;
    const {
      amount,
      refundMethod,
      notes,
      externalReference,
      processorTransactionId,
      account,
      settlementFee,
      transactionDate,
    }: ReceiveCreditNoteRefundInput = req.body;
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const result = await runTransactionWithRetry(async (session) => {
      const note = await DebitCreditNote.findById(noteId).session(session);
      if (!note) throw new AppError("Credit note not found", 404);

      if (note.type !== "credit") {
        throw new AppError(
          `Note ${note.noteNumber} is a debit note: it is money you owe the supplier, not money coming back. Pay it instead.`,
          400,
        );
      }

      if (note.refundMethod === "supplier_credit") {
        throw new AppError(
          `Note ${note.noteNumber} is store credit, not a cash refund. Spend it by paying an invoice with "supplier_credit".`,
          400,
        );
      }

      const refundAmount = round2(amount);
      const remaining = round2(note.totalAmount - (note.amountSettled || 0));

      if (remaining <= 0) {
        throw new AppError(
          `Note ${note.noteNumber} has already been settled in full.`,
          400,
        );
      }
      if (refundAmount > remaining) {
        throw new AppError(
          `Cannot log ${refundAmount}. The supplier only owes ${remaining} on note ${note.noteNumber}.`,
          400,
        );
      }

      // The note says how the refund was agreed; the body may say how the
      // money actually arrived (agreed cash, paid by bank transfer).
      const actualMethod = refundMethod ?? note.refundMethod;
      await assertAccountAcceptsTender(account, actualMethod, session);

      // Real money in, reversing part of a purchase: refund_in, never income.
      const [transaction] = await FinancialTransaction.create(
        [
          {
            transactionType: "refund_in",
            amount: refundAmount,
            paymentMethod: actualMethod,
            referenceType: MODEL_NAMES.DEBIT_CREDIT_NOTE,
            referenceId: note._id,
            description: `Cash refund received against credit note ${note.noteNumber}.`,
            notes,
            recordedBy: user._id,
            externalReference,
            processorTransactionId,
            account,
            settlementFee,
            transactionDate,
          },
        ],
        { session },
      );

      const pendingBefore = noteContribution(note).pendingRefunds;
      note.amountSettled = round2((note.amountSettled || 0) + refundAmount);

      // Fully repaid in cash is a terminal state the hook leaves alone;
      // anything less and the hook derives "partially_settled".
      if (note.amountSettled >= note.totalAmount - 0.01) {
        note.status = "refunded_in_cash";
      }
      await note.save({ session });

      // The money arrived, so it stops being a receivable.
      await syncSupplierBalances(
        note.supplier,
        {
          pendingRefunds: noteContribution(note).pendingRefunds - pendingBefore,
        },
        session,
      );

      return { creditNote: note, transaction };
    });

    return res.status(200).json({
      status: "success",
      message: "Refund recorded against the credit note",
      data: result,
    });
  },
);

/**
 * Corrects how a CREDIT NOTE will be made good: spendable store credit, or
 * cash the supplier pays back.
 *
 * This is the only field on a note that can be changed after the fact, and
 * deliberately so. The amounts and the items are a record of what was agreed
 * with the supplier; if those are wrong the fix is another note, not a rewrite
 * of history. `refundMethod` is different: it is a decision about the future,
 * and picking the wrong one is an easy mistake to make.
 *
 * It moves real balances, which is why it needs its own endpoint rather than a
 * generic update:
 *   supplier_credit -> cash   the remainder stops being spendable and becomes
 *                             money we are waiting on
 *   cash -> supplier_credit   the opposite
 *
 * Anything already settled stays settled: only the REMAINDER moves between the
 * two buckets.
 */

//! Shouldn't we prevent the updating of a partially settled note? and i am not talkong about the notes that are partially settled by short closing an invoice. Look into it
export const updateCreditNoteRefundMethod = catchAsync(
  async (req: Request, res: Response) => {
    const { noteId } = req.params;
    const { refundMethod }: UpdateCreditNoteRefundMethodInput = req.body;
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const result = await runTransactionWithRetry(async (session) => {
      const note = await DebitCreditNote.findById(noteId).session(session);
      if (!note) throw new AppError("Credit note not found", 404);

      if (note.type !== "credit") {
        throw new AppError(
          `Note ${note.noteNumber} is a debit note: it is money you owe, so there is no refund method to choose.`,
          400,
        );
      }

      if (note.status === "refunded_in_cash") {
        throw new AppError(
          `Note ${note.noteNumber} has already been refunded in cash and cannot be changed.`,
          400,
        );
      }

      const remaining = round2(note.totalAmount - (note.amountSettled || 0));
      if (remaining <= 0) {
        throw new AppError(
          `Note ${note.noteNumber} is fully settled, so changing its refund method would have no effect.`,
          400,
        );
      }

      if (note.refundMethod === refundMethod) {
        throw new AppError(
          `Note ${note.noteNumber} is already set to '${refundMethod}'.`,
          400,
        );
      }

      // Snapshot both buckets BEFORE the switch; the remainder moves from one
      // to the other (see supplierBalance.service).
      const before = noteContribution(note);

      note.refundMethod = refundMethod;
      await note.save({ session });

      const after = noteContribution(note);
      await syncSupplierBalances(
        note.supplier,
        {
          storeCredit: after.storeCredit - before.storeCredit,
          pendingRefunds: after.pendingRefunds - before.pendingRefunds,
        },
        session,
      );

      return {
        creditNote: note,
        remainderMoved: remaining,
        storeCreditChange: round2(after.storeCredit - before.storeCredit),
        pendingRefundChange: round2(
          after.pendingRefunds - before.pendingRefunds,
        ),
      };
    });

    return res.status(200).json({
      status: "success",
      message: `Credit note refund method set to ${refundMethod}`,
      data: result,
    });
  },
);

// ============================================================================
// PAYING A DEBIT NOTE
// ============================================================================
/**
 * Settles a DEBIT note: money the garage owes on top of an invoice, raised when
 * a cost correction went the supplier's way.
 *
 * Open debit notes count toward `totalUnpaidInvoices`, so without this they sit
 * in accounts payable forever. The invoice they reference is untouched: it was
 * already settled on its own terms, and the note is the new open document.
 *
 * Payable in cash or with store credit, same as an invoice. Store credit is
 * drawn FIFO across the supplier's credit documents, one ledger row per
 * document, so every unit of credit spent names where it came from.
 */
export const payDebitNote = catchAsync(async (req: Request, res: Response) => {
  const { noteId } = req.params;
  const {
    amount,
    paymentMethod,
    notes,
    externalReference,
    processorTransactionId,
    account,
    settlementFee,
    transactionDate,
  }: PayDebitNoteInput = req.body;
  const user = req.user;
  if (!user) throw new AppError("Unauthorized", 401);

  const result = await runTransactionWithRetry(async (session) => {
    const note = await DebitCreditNote.findById(noteId).session(session);
    if (!note) throw new AppError("Debit note not found", 404);

    if (note.type !== "debit") {
      throw new AppError(
        `Note ${note.noteNumber} is a credit note: it is money owed TO you, not by you. Spend it on an invoice or record the refund instead.`,
        400,
      );
    }

    const payment = round2(amount);
    const outstanding = round2(note.totalAmount - (note.amountSettled || 0));

    if (outstanding <= 0) {
      throw new AppError(
        `Note ${note.noteNumber} is already paid in full.`,
        400,
      );
    }
    if (payment > outstanding) {
      throw new AppError(
        `Cannot pay ${payment}. Only ${outstanding} is outstanding on note ${note.noteNumber}.`,
        400,
      );
    }

    // Snapshot what this note contributes to AP before paying it down.
    const before = noteContribution(note);

    // Store credit is drawn from the supplier's credit documents, which
    // throws if there is not enough to cover it.
    const allocations =
      paymentMethod === "supplier_credit"
        ? await allocateSupplierStoreCredit(note.supplier, payment, session)
        : [];

    // Only the cash branch below names an account; a credit draw settles the
    // note without any money resting anywhere.
    if (allocations.length === 0) {
      await assertAccountAcceptsTender(account, paymentMethod, session);
    }

    note.amountSettled = round2((note.amountSettled || 0) + payment);
    await note.save({ session });

    const settles = {
      transactionType: "expense" as const,
      referenceType: MODEL_NAMES.DEBIT_CREDIT_NOTE,
      referenceId: note._id,
      recordedBy: user._id,
    };

    const rows =
      allocations.length > 0
        ? allocations.map((a) => ({
            ...settles,
            amount: a.amount,
            paymentMethod: "supplier_credit" as const,
            appliedCreditDocumentType: a.documentType,
            appliedCreditDocumentId: a.documentId,
            description: `Store credit from ${a.documentNumber} applied to debit note ${note.noteNumber}.`,
            notes,
          }))
        : [
            {
              ...settles,
              amount: payment,
              paymentMethod,
              description: `Payment applied to debit note ${note.noteNumber}.`,
              notes,
              // Only the cash branch takes these: the credit rows above
              // settle the note without touching a bank account.
              externalReference,
              processorTransactionId,
              account,
              settlementFee,
              transactionDate,
            },
          ];

    const transactions = await FinancialTransaction.insertMany(rows, {
      session,
    });

    const after = noteContribution(note);
    await syncSupplierBalances(
      note.supplier,
      {
        unpaidInvoices: after.unpaidInvoices - before.unpaidInvoices,
        storeCredit: allocations.length > 0 ? -payment : 0,
      },
      session,
    );

    return { debitNote: note, transactions, creditAllocations: allocations };
  });

  return res.status(200).json({
    status: "success",
    message: "Payment applied to the debit note",
    data: result,
  });
});

// ============================================================================
// WRITING OFF AN INVOICE BALANCE
// ============================================================================
/**
 * Forgives a tiny leftover balance so an invoice can close.
 *
 * Same idea as the supplier-return write-off, and capped by the same
 * MAX_WRITE_OFF_LIMIT: an invoice left a few cents short by rounding should not
 * sit in accounts payable forever, but a real debt must not be written off
 * either. Anything bigger is a credit note or an actual payment.
 *
 * Recorded as a `write_off` row, which moves no cash and is excluded from cash
 * reports, and bumps `amountPaid` so determinePaymentStatus can reach "paid".
 */
export const writeOffSupplierInvoiceBalance = catchAsync(
  async (req: Request, res: Response) => {
    const { invoiceId } = req.params;
    const { notes, transactionDate }: WriteOffSupplierInvoiceInput = req.body;
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const result = await runTransactionWithRetry(async (session) => {
      const invoice =
        await SupplierInvoice.findById(invoiceId).session(session);
      if (!invoice) throw new AppError("Invoice not found", 404);

      if (invoice.status !== "approved") {
        throw new AppError(
          `Only approved invoices carry a balance to write off. This invoice is '${invoice.status}'.`,
          400,
        );
      }

      const outstanding = round2(
        invoice.grandTotal - (invoice.amountPaid || 0),
      );

      if (outstanding <= 0) {
        throw new AppError("This invoice has no outstanding balance.", 400);
      }
      if (outstanding > MAX_WRITE_OFF_LIMIT) {
        throw new AppError(
          `Balance (${outstanding}) exceeds the maximum allowed write-off (${MAX_WRITE_OFF_LIMIT}). Pay it, or raise a credit note if the supplier agrees it is not owed.`,
          400,
        );
      }

      const unpaidBefore = invoiceUnpaidContribution(invoice);

      const [transaction] = await FinancialTransaction.create(
        [
          {
            transactionType: "expense",
            amount: outstanding,
            paymentMethod: "write_off",
            referenceType: MODEL_NAMES.SUPPLIER_INVOICE,
            referenceId: invoice._id,
            description: `Small balance write-off closing invoice ${invoice.invoiceNumber}.`,
            notes,
            recordedBy: user._id,
            // No reference and no fee - nothing moved, no bank involved - but
            // the decision still falls in a period, and closing a month often
            // means dating it inside the one being closed.
            transactionDate,
          },
        ],
        { session },
      );

      invoice.amountPaid = round2((invoice.amountPaid || 0) + outstanding);
      invoice.paymentStatus = determinePaymentStatus(
        invoice.amountPaid,
        invoice.grandTotal,
      );
      await invoice.save({ session });

      await syncSupplierBalances(
        invoice.supplierId,
        { unpaidInvoices: invoiceUnpaidContribution(invoice) - unpaidBefore },
        session,
      );

      return { invoice, writtenOff: outstanding, transaction };
    });

    return res.status(200).json({
      status: "success",
      message: "Balance written off and invoice closed",
      data: result,
    });
  },
);

// ============================================================================
// REVERSING A LEDGER ROW
// ============================================================================
/**
 * Cancels a FinancialTransaction that should not have been recorded: a payment
 * entered twice, a refund logged against the wrong document, cash recorded for
 * the wrong amount.
 *
 * THE LEDGER IS APPEND-ONLY. Nothing is deleted and no amount is ever edited,
 * because the row is evidence of what someone recorded and when. Instead:
 *
 *   1. a MIRROR row is written with the opposite transactionType and the same
 *      amount, linked to the original by `reversalOf`;
 *   2. the original is stamped with `reversedByTransaction`, which both marks
 *      it void and stops it being reversed twice;
 *   3. everything the original moved is walked back — the document it settled,
 *      any credit document it drew from, and the supplier balances.
 *
 * Step 3 is the part that matters: a reversal that only wrote the mirror row
 * would balance the ledger while leaving the invoice still marked paid.
 *
 * To correct an amount, reverse the row and record the right one. There is
 * deliberately no "edit".
 */

/** expense <-> refund_in, income <-> refund_out. Keeps amounts positive. */
const MIRROR_TRANSACTION_TYPE: Record<TransactionType, TransactionType> = {
  expense: "refund_in",
  refund_in: "expense",
  income: "refund_out",
  refund_out: "income",
};

/**
 * THE REVERSAL ITSELF, extracted so it can run inside somebody else's
 * transaction. `reverseFinancialTransaction` is the endpoint; the bounce
 * endpoint calls this directly, because a bounced cheque is not "mark it
 * failed and then please remember to reverse it" - the reversal IS what a
 * bounce means, and leaving it to a second call would let an admin mark a
 * cheque failed while the invoice still reads paid.
 *
 * That is a departure from the rule `reopenShortClosedItem` follows (refuse,
 * and point at the reverse endpoint), and the difference is what the caller
 * is asking for: reopening a short-close is an INVENTORY operation whose
 * ledger consequences would be a hidden side effect, while a bounce is a
 * statement about this exact row and nothing else.
 *
 * Takes a `session` and never opens its own, so the caller decides what is
 * atomic with what.
 */
const performReversal = async ({
  transactionId,
  notes,
  transactionDate,
  userId,
  session,
  describe,
}: {
  transactionId: string;
  notes?: string;
  transactionDate?: Date;
  userId: Types.ObjectId;
  session: ClientSession;
  /** Overrides the mirror's description, so a bounce can say why. */
  describe?: (original: IFinancialTransaction, amount: number) => string;
}) => {
  {
    {
      const original =
        await FinancialTransaction.findById(transactionId).session(session);
      if (!original) throw new AppError("Transaction not found", 404);

      if (original.reversedByTransaction) {
        throw new AppError("This transaction has already been reversed.", 400);
      }
      if (original.reversalOf) {
        throw new AppError(
          "This transaction is itself a reversal. Record a fresh transaction instead of reversing a reversal.",
          400,
        );
      }
      // 200
      const amount = round2(original.amount);

      // Guards against walking a document into a negative number, which means
      // it has moved on since (e.g. the credit was already re-spent).
      const pull = (current: number, label: string) => {
        const next = round2((current || 0) - amount);
        if (next < -0.01) {
          throw new AppError(
            `Cannot reverse: ${label} is only ${round2(current || 0)}, so removing ${amount} would leave it negative. The document has changed since this transaction was recorded.`,
            400,
          );
        }
        return Math.max(0, next);
      };

      const balanceDelta: SupplierBalanceDelta = {};
      let affected: Record<string, unknown> = {};

      // ---- restore a credit document this row drew store credit from -------
      // Puts store credit back on the document it was DRAWN FROM. Only rows
      // that spent credit have one, so for every other row this returns
      // immediately. The document here is never the one the switch below
      // walks back: `referenceId` is what was settled, while
      // `appliedCreditDocumentId` is where the credit came from.
      const restoreCreditSource = async () => {
        if (
          original.paymentMethod !== "supplier_credit" ||
          !original.appliedCreditDocumentId
        ) {
          return;
        }

        // Defensive: a row that claims to have settled a document using that
        // same document as the credit source is nonsense, and walking it back
        // twice would double-count.
        if (
          original.appliedCreditDocumentId.toString() ===
          original.referenceId.toString()
        ) {
          return;
        }

        if (
          original.appliedCreditDocumentType === MODEL_NAMES.SUPPLIER_RETURN
        ) {
          // 900 refund
          // 500 credit applied
          const ret = await SupplierReturn.findById(
            original.appliedCreditDocumentId,
          ).session(session);
          if (!ret) throw new AppError("Credit source return not found", 404);

          // 900 - 500 = 400
          const creditBefore = returnStoreCreditContribution(ret);
          // 500 - 200 = 300
          ret.creditApplied = pull(ret.creditApplied || 0, "credit applied");
          await ret.save({ session });
          // now the returnStoreCreditContribution = 600 after the update
          // so 600 - 400 = 200
          balanceDelta.storeCredit =
            (balanceDelta.storeCredit ?? 0) +
            (returnStoreCreditContribution(ret) - creditBefore);
          affected.creditSource = ret;
          return;
        }
        // If the current document isn't a supplierReturn then it has to be a credit note, because a debit note can't be used as a payment inside a finanacial transaction entry therefore if the  original.paymentMethod !== "supplier_credit" inside the if condition above is true then it can't be a debit note.
        const note = await DebitCreditNote.findById(
          original.appliedCreditDocumentId,
        ).session(session);
        if (!note) throw new AppError("Credit source note not found", 404);

        const before = noteContribution(note);
        // 500 - 200 = 300
        note.amountSettled = pull(note.amountSettled || 0, "amount settled");
        if (note.status === "refunded_in_cash") note.status = "open";
        await note.save({ session });

        const after = noteContribution(note);

        balanceDelta.storeCredit =
          (balanceDelta.storeCredit ?? 0) +
          (after.storeCredit - before.storeCredit);

        //! Note: If the pendingRefund property is confsuing you, look inside the noteContribution function used above.

        balanceDelta.pendingRefunds =
          (balanceDelta.pendingRefunds ?? 0) +
          (after.pendingRefunds - before.pendingRefunds);

        affected.creditSource = note;
      };

      // ---- walk back the document this row settled -------------------------
      let supplierId: Types.ObjectId | undefined;

      switch (original.referenceType) {
        case MODEL_NAMES.SUPPLIER_INVOICE: {
          const invoice = await SupplierInvoice.findById(
            original.referenceId,
          ).session(session);
          if (!invoice) throw new AppError("Invoice not found", 404);
          supplierId = invoice.supplierId;

          const unpaidBefore = invoiceUnpaidContribution(invoice);
          invoice.amountPaid = pull(invoice.amountPaid || 0, "amount paid");
          invoice.paymentStatus = determinePaymentStatus(
            invoice.amountPaid,
            invoice.grandTotal,
          );
          await invoice.save({ session });

          balanceDelta.unpaidInvoices =
            invoiceUnpaidContribution(invoice) - unpaidBefore;
          affected.invoice = invoice;

          // If this payment was made with store credit, hand that credit back.
          await restoreCreditSource();
          break;
        }

        case MODEL_NAMES.SUPPLIER_RETURN: {
          const ret = await SupplierReturn.findById(
            original.referenceId,
          ).session(session);
          if (!ret) throw new AppError("Supplier return not found", 404);
          supplierId = ret.supplier;

          // Covers both a received cash refund and a written-off shortfall:
          // both moved refundAmountReceived.
          const pendingBefore = returnPendingRefundContribution(ret);
          ret.refundAmountReceived = pull(
            ret.refundAmountReceived || 0,
            "refund received",
          );
          await ret.save({ session });

          balanceDelta.pendingRefunds =
            returnPendingRefundContribution(ret) - pendingBefore;
          affected.supplierReturn = ret;
          break;
        }

        case MODEL_NAMES.DEBIT_CREDIT_NOTE: {
          const note = await DebitCreditNote.findById(
            original.referenceId,
          ).session(session);
          if (!note) throw new AppError("Note not found", 404);
          supplierId = note.supplier;

          const before = noteContribution(note);
          note.amountSettled = pull(note.amountSettled || 0, "amount settled");
          // A fully cash-refunded note is terminal, so reopen it before the
          // hook re-derives the status from amountSettled.
          if (note.status === "refunded_in_cash") note.status = "open";
          await note.save({ session });
          const after = noteContribution(note);

          balanceDelta.unpaidInvoices =
            after.unpaidInvoices - before.unpaidInvoices;

          balanceDelta.storeCredit = after.storeCredit - before.storeCredit;

          balanceDelta.pendingRefunds =
            after.pendingRefunds - before.pendingRefunds;

          affected.note = note;

          // A debit note paid with store credit also drew from a DIFFERENT
          // credit document (a return or a credit note), which has to go back
          // too. That is a separate document from the note above, which is why
          // both are pulled and saved.
          await restoreCreditSource();
          break;
        }

        case MODEL_NAMES.SERVICES: {
          const service = await Service.findById(original.referenceId).session(
            session,
          );
          if (!service) throw new AppError("Service ticket not found", 404);

          // income means money came in, so reversing takes it back out;
          // refund_out means money went back to the customer, so reversing
          // puts it back on the ticket.
          if (original.transactionType === "income") {
            service.amountReceived = pull(
              service.amountReceived || 0,
              "amount received",
            );
          } else {
            service.amountReceived = round2(
              (service.amountReceived || 0) + amount,
            );
          }

          if (service.amountReceived >= service.grandTotal - 0.01) {
            service.paymentStatus = "paid";
          } else if (service.amountReceived > 0) {
            service.paymentStatus = "partially-paid";
          } else {
            service.paymentStatus = "unpaid";
          }
          await service.save({ session });
          affected.service = service;
          break;
        }

        default:
          throw new AppError(
            `Reversing a '${original.referenceType}' transaction is not supported yet.`,
            400,
          );
      }

      // ---- the mirror row, and void the original --------------------------
      const [mirror] = await FinancialTransaction.create(
        [
          {
            transactionType: MIRROR_TRANSACTION_TYPE[original.transactionType],
            amount,
            paymentMethod: original.paymentMethod,
            referenceType: original.referenceType,
            referenceId: original.referenceId,
            appliedCreditDocumentType: original.appliedCreditDocumentType,
            appliedCreditDocumentId: original.appliedCreditDocumentId,
            reversalOf: original._id,
            /**
             * The mirror carries the original's `externalReference` and NOT
             * its `processorTransactionId`, which looks inconsistent and is
             * not. The reference names the INSTRUMENT being undone - the
             * cheque that bounced, the transfer being sent back - and is the
             * only identifier the reversal has, which is also why copying it
             * is what lets a cheque reversal satisfy the model's reference
             * requirement. The processor id is a UNIQUE key standing for one
             * specific charge at the processor: copying it would collide with
             * the original on the idempotency index, and would claim the
             * processor had charged twice. A genuine refund at the processor
             * is its own charge with its own id, recorded as its own row.
             */
            externalReference: original.externalReference,
            /**
             * THE MIRROR LANDS IN THE SAME ACCOUNT, and unlike the processor
             * id this one is copied without hesitation: money comes back the
             * way it went out. A cheque drawn on the current account bounces
             * back into that account; a card refund goes back through the
             * provider that took it. Taking an account from the caller here
             * would let a reversal claim the money returned somewhere the
             * original payment never touched, which is precisely the
             * unreconcilable row this field exists to prevent - and a
             * `supplier_credit` or `write_off` original carries no account,
             * so the mirror correctly carries none either.
             */
            account: original.account,
            description: describe
              ? describe(original, amount)
              : `Reversal of ${original.transactionType} ${amount} recorded on ${original.transactionDate.toISOString().slice(0, 10)}.`,
            notes,
            recordedBy: userId,
            /**
             * The REVERSAL'S OWN value date, deliberately not the original's.
             * A cheque written on the 1st that the bank returns on the 12th
             * un-pays the invoice on the 12th - the money was gone for eleven
             * days and came back on a day of its own. Copying the original's
             * date would file both halves in the same period and make a
             * cross-month reversal invisible in both. Defaults to now, which
             * is right for the ordinary case of correcting a mistake today.
             */
            transactionDate,
          },
        ],
        { session },
      );

      if (!mirror) throw new AppError("Failed to record the reversal", 500);
      original.reversedByTransaction = mirror._id as Types.ObjectId;
      await original.save({ session });

      if (supplierId) {
        await syncSupplierBalances(supplierId, balanceDelta, session);
      }

      return { reversal: mirror, reversed: original, affected };
    }
  }
};

export const reverseFinancialTransaction = catchAsync(
  async (req: Request, res: Response) => {
    const { transactionId } = req.params;
    const { notes, transactionDate }: ReverseFinancialTransactionInput =
      req.body;
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const result = await runTransactionWithRetry(async (session) =>
      performReversal({
        transactionId: transactionId as string,
        notes,
        transactionDate,
        userId: user._id as Types.ObjectId,
        session,
      }),
    );

    return res.status(200).json({
      status: "success",
      message: "Transaction reversed",
      data: result,
    });
  },
);

// =============================================================================
// CLEARING
// =============================================================================
/**
 * A row is written when the money moves COMMERCIALLY - the cheque is handed
 * over, the invoice is settled as far as the supplier is concerned - and these
 * two endpoints record what the bank did about it afterwards. See
 * `IFinancialTransaction.clearingStatus` for why the row is not simply
 * withheld until it clears.
 *
 * Only a `pending` row can be cleared or bounced, and the refusals are worded
 * apart because each one means something different to whoever is looking at
 * it:
 *  - `cleared`         already done; saying so again is a no-op, not an error
 *                      worth hiding behind a vague message.
 *  - `failed`          already bounced AND reversed. Clearing it now would
 *                      claim money arrived that was reversed out.
 *  - `not_applicable`  store credit or a write-off. No bank was ever involved.
 */
const assertClearable = (tx: IFinancialTransaction) => {
  if (tx.clearingStatus === "cleared") {
    throw new AppError(
      `This payment is already marked cleared${tx.clearedAt ? ` (${tx.clearedAt.toISOString().slice(0, 10)})` : ""}.`,
      400,
    );
  }
  if (tx.clearingStatus === "failed") {
    throw new AppError(
      "This payment already bounced and was reversed. Record the replacement payment as a new transaction rather than clearing this one.",
      400,
    );
  }
  if (tx.clearingStatus === "not_applicable") {
    throw new AppError(
      `A '${tx.paymentMethod}' settlement never passes through a bank, so there is nothing to clear.`,
      400,
    );
  }
};

/**
 * The bank took it. Nothing financial moves: the document was settled when the
 * row was written, so this changes only whether the row counts as CASH ON HAND
 * (`clearedCashFilter()`) and whether it still shows on the outstanding-cheques
 * report. No ledger row, no balance delta - which is exactly why it is a
 * status change on an append-only row and not an edit of one: no amount, no
 * method and no date of record is touched.
 */
export const markTransactionCleared = catchAsync(
  async (req: Request, res: Response) => {
    const { transactionId } = req.params;
    const { clearedAt }: MarkTransactionClearedInput = req.body;
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const result = await runTransactionWithRetry(async (session) => {
      const tx =
        await FinancialTransaction.findById(transactionId).session(session);
      if (!tx) throw new AppError("Transaction not found", 404);

      assertClearable(tx);

      tx.clearingStatus = "cleared";
      // The date the BANK settled it, which is not today when the admin is
      // working through a statement for last week. Defaults to now.
      tx.clearedAt = clearedAt ?? new Date();
      await tx.save({ session });

      return { transaction: tx };
    });

    return res.status(200).json({
      status: "success",
      message: "Payment marked cleared",
      data: result,
    });
  },
);

/**
 * It did not settle - a bounced cheque, a returned transfer.
 *
 * TWO THINGS HAPPEN, IN ONE TRANSACTION, AND THE SECOND IS THE POINT: the row
 * is stamped `failed`, and then REVERSED through the ordinary machinery. The
 * money never arrived, so the invoice has to go back to owing, the supplier
 * balance has to come back, and `paymentStatus` has to re-derive - and
 * `performReversal` is the one piece of code that walks all of that back
 * correctly, whichever kind of document the row settled.
 *
 * WHY NOT JUST FLIP THE STATUS. Because the ledger is append-only and the
 * ORIGINAL ROW ALREADY MOVED THINGS: it raised `amountPaid`, moved
 * `paymentStatus`, lowered `totalUnpaidInvoices`, possibly drew store credit
 * off another document. A status field cannot un-move any of that; only an
 * opposing row can, and that is what a reversal is. The status says why the
 * reversal exists; the reversal is what fixes the books.
 *
 * The mirror's `transactionDate` is the day the BANK RETURNED IT, which is why
 * it is accepted here and not copied from the original: a cheque written on
 * the 1st and returned on the 12th was genuinely paid for eleven days, and
 * filing both halves in one period would hide a cross-month bounce in both.
 *
 * ORDER MATTERS. The status is saved FIRST, because `performReversal` loads
 * its own copy of the document and stamps `reversedByTransaction` on it;
 * reversing first and marking second would write a stale copy back and lose
 * that link.
 */
export const markTransactionBounced = catchAsync(
  async (req: Request, res: Response) => {
    const { transactionId } = req.params;
    const { notes, transactionDate }: MarkTransactionBouncedInput = req.body;
    const user = req.user;
    if (!user) throw new AppError("Unauthorized", 401);

    const result = await runTransactionWithRetry(async (session) => {
      const tx =
        await FinancialTransaction.findById(transactionId).session(session);
      if (!tx) throw new AppError("Transaction not found", 404);

      assertClearable(tx);

      tx.clearingStatus = "failed";
      await tx.save({ session });

      const reversal = await performReversal({
        transactionId: transactionId as string,
        notes,
        transactionDate,
        userId: user._id as Types.ObjectId,
        session,
        describe: (original, amount) =>
          `Bounced ${original.paymentMethod}${original.externalReference ? ` ${original.externalReference}` : ""}: ${amount} returned unpaid by the bank.`,
      });

      return reversal;
    });

    return res.status(200).json({
      status: "success",
      message:
        "Payment marked as bounced and reversed. The document it settled is owing again.",
      data: result,
    });
  },
);
