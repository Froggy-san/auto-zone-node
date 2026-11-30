import express from "express";
import { protect, restrictTo } from "../controllers/auth.controller";
import { validate } from "../middleware/validateMiddleware";
import {
  addServicePayment,
  getAllFinancialTransactions,
  getFinancialSummary,
  markTransactionBounced,
  markTransactionCleared,
  getFinancialTransaction,
  issueServiceRefund,
  payDebitNote,
  paySupplierInvoice,
  receiveCreditNoteRefund,
  reverseFinancialTransaction,
  updateCreditNoteRefundMethod,
  writeOffSupplierInvoiceBalance,
  receiveSupplierRefund,
} from "../controllers/financialTransaction.controller";
import {
  markTransactionBouncedSchema,
  markTransactionClearedSchema,
  payDebitNoteSchema,
  paySupplierInvoiceSchema,
  receiveCreditNoteRefundSchema,
  receiveSupplierRefundSchema,
  reverseFinancialTransactionSchema,
  servicePaymentSchema,
  updateCreditNoteRefundMethodSchema,
  writeOffSupplierInvoiceSchema,
  financialSummarySchema,
} from "../validators/financialTransaction.validator";
import { paramIdSchema } from "../validators/commen";

const router = express.Router();

router.use(protect, restrictTo("admin"));

// ==========================================
// Supplier invoices
// ==========================================
router.patch(
  "/invoices/:invoiceId/pay",
  validate(paySupplierInvoiceSchema),
  paySupplierInvoice,
);

// Forgive a tiny leftover balance so the invoice can close.
router.patch(
  "/invoices/:invoiceId/write-off",
  validate(writeOffSupplierInvoiceSchema),
  writeOffSupplierInvoiceBalance,
);

// ==========================================
// Supplier returns
// ==========================================
// Cash the supplier paid back for returned goods.
router.patch(
  "/returns/:id/receive-refund",
  validate(receiveSupplierRefundSchema),
  receiveSupplierRefund,
);

// ==========================================
// Debit / credit notes
// ==========================================
// Pay a debit note: money owed on top of an already-settled invoice.
router.patch("/notes/:noteId/pay", validate(payDebitNoteSchema), payDebitNote);

// Cash the supplier paid back against a credit note.
router.patch(
  "/notes/:noteId/receive-refund",
  validate(receiveCreditNoteRefundSchema),
  receiveCreditNoteRefund,
);

// The only mutable field on a note: how the remaining value comes back.
router.patch(
  "/notes/:noteId/refund-method",
  validate(updateCreditNoteRefundMethodSchema),
  updateCreditNoteRefundMethod,
);

// ==========================================
// Service tickets (customer side)
// ==========================================
router.patch(
  "/services/:id/payments",
  validate(servicePaymentSchema),
  addServicePayment,
);

router.patch(
  "/services/:id/refunds",
  validate(servicePaymentSchema),
  issueServiceRefund,
);

// ==========================================
// The ledger itself
// ==========================================
// Cancel a row with a mirror row. The ledger is append-only; nothing is
// deleted or edited. See reverseFinancialTransaction.
router.post(
  "/:transactionId/reverse",
  validate(reverseFinancialTransactionSchema),
  reverseFinancialTransaction,
);

// Clearing: a row is recorded when the money moves commercially, and these
// two say what the bank did about it. Only a `pending` row (today, only a
// cheque) can take either. A bounce also REVERSES the row - the money never
// arrived, so the document it settled is owing again.
router.patch(
  "/:transactionId/clear",
  validate(markTransactionClearedSchema),
  markTransactionCleared,
);

router.patch(
  "/:transactionId/bounce",
  validate(markTransactionBouncedSchema),
  markTransactionBounced,
);

// THE CASH REPORT. Registered BEFORE "/:id" on purpose: Express matches in
// declaration order, so with the parameterised route first, GET /summary would
// be read as GET /:id with id="summary" and fail the ObjectId validator.
router.get("/summary", validate(financialSummarySchema), getFinancialSummary);

router.route("/").get(getAllFinancialTransactions);
router.route("/:id").get(validate(paramIdSchema), getFinancialTransaction);

export default router;
