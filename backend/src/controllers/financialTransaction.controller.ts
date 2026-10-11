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
import { AppError } from "../utils/appError";
import { catchAsync } from "../utils/catchAsync";
import { runTransactionWithRetry } from "../utils/transactionRetry";
import { SupplierReturn } from "../models/supplierReturn.model";
import {
  FinancialTransaction,
  isCashPaymentMethod,
} from "../models/financialTransaction.model";
import { MODEL_NAMES } from "../@types/modelNames";
import { SupplierInvoice } from "../models/supplierInvoice.model";
import { determinePaymentStatus } from "./supplierInvoice.controller";
import { Service } from "../models/service.model";
import { Supplier } from "../models/supplier.model";
import { DebitCreditNote } from "../models/debitCreditNote.model";
import {
  PaySupplierInvoiceInput,
  ReceiveCreditNoteRefundInput,
  ReceiveSupplierRefundInput,
} from "../validators/financialTransaction.validator";
import { formatNumberToFixed } from "../utils/helper";
import {
  allocateSupplierStoreCredit,
  invoiceUnpaidContribution,
  syncSupplierBalances,
} from "../services/supplierBalance.service";

const round2 = (n: number) => formatNumberToFixed(n || 0, 2);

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
 * Does not touch the supplier's balances. A cash refund settles the RETURN
 * directly; the original invoice (and so totalUnpaidInvoices) is unaffected,
 * and no store credit is involved.
 */
export const receiveSupplierRefund = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params; // The SupplierReturn ID
    const { amount, refundMethod, notes }: ReceiveSupplierRefundInput =
      req.body;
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
          },
        ],
        { session },
      );

      // 4. Update the return. The model hook derives refundStatus from this.
      supplierReturn.refundAmountReceived = round2(
        (supplierReturn.refundAmountReceived || 0) + refundAmount,
      );
      await supplierReturn.save({ session });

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

      const cashRows = lines
        .filter((p) => p.paymentMethod !== "supplier_credit")
        .map((p) => ({
          ...settles,
          amount: p.amount,
          paymentMethod: p.paymentMethod,
          description: `Payment applied to invoice ${invoice.invoiceNumber}.`,
          notes: p.notes,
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
    const { amount, paymentMethod, notes } = req.body;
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
    const { amount, paymentMethod, notes } = req.body;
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
 * Balances are deliberately untouched. A cash-refund note was never counted
 * toward `availableStoreCredit` (you cannot spend money that has not arrived)
 * and it does not affect accounts payable, so the only records are the ledger
 * row and the note closing out.
 */
export const receiveCreditNoteRefund = catchAsync(
  async (req: Request, res: Response) => {
    const { noteId } = req.params;
    const { amount, refundMethod, notes }: ReceiveCreditNoteRefundInput =
      req.body;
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
          },
        ],
        { session },
      );

      note.amountSettled = round2((note.amountSettled || 0) + refundAmount);

      // Fully repaid in cash is a terminal state the hook leaves alone;
      // anything less and the hook derives "partially_settled".
      if (note.amountSettled >= note.totalAmount - 0.01) {
        note.status = "refunded_in_cash";
      }
      await note.save({ session });

      return { creditNote: note, transaction };
    });

    return res.status(200).json({
      status: "success",
      message: "Refund recorded against the credit note",
      data: result,
    });
  },
);
