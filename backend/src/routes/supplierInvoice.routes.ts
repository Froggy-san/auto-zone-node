import express from "express";
import { protect, restrictTo } from "../controllers/auth.controller";
import {
  addBoughtItem,
  adjustSupplierItemCost,
  createSupplierInvoice,
  deleteSupplierInvoice,
  deleteSupplierItem,
  getAllSupplierInvoices,
  getSupplierInvoice,
  shortCloseSupplierItem,
  updateSupplierInvoice,
  updateSupplierItem,
} from "../controllers/supplierInvoice.controller";
import { receiveCreditNoteRefund } from "../controllers/financialTransaction.controller";
import { receiveCreditNoteRefundSchema } from "../validators/financialTransaction.validator";
import { validate } from "../middleware/validateMiddleware";
import {
  addBoughtItemSchema,
  createSupplierInvoiceSchema,
  deleteSupplierItemSchema,
  updateSupplierInvoiceSchema,
  updateSupplierItemSchema,
  deleteSupplierInvoiceSchema,
  AdjustSupplierItemCostSchema, // Added for completeness
  shortCloseSupplierItemSchema,
} from "../validators/supplierInvoice.validator";
import { paramIdSchema } from "../validators/commen";

const router = express.Router();

// Globally protect all supplier invoice endpoints
router.use(protect, restrictTo("admin"));

// ==========================================
// 📦 Nested Invoice Item Routes
// ==========================================

// Add a brand new item to an existing invoice
router.post("/:id/items", validate(addBoughtItemSchema), addBoughtItem);

// Update or remove a specific item inside an invoice
router
  .route("/:invoiceId/items/:itemId")
  .patch(validate(updateSupplierItemSchema), updateSupplierItem)
  .delete(validate(deleteSupplierItemSchema), deleteSupplierItem);

router.patch(
  "/:invoiceId/:itemId/cost",
  validate(AdjustSupplierItemCostSchema),
  adjustSupplierItemCost,
);

// Close a line the supplier will never finish delivering: credits the
// undelivered units so fulfillment and payment can both resolve.
router.patch(
  "/:invoiceId/items/:itemId/short-close",
  validate(shortCloseSupplierItemSchema),
  shortCloseSupplierItem,
);

// Record cash the supplier paid back against a credit note raised from an
// invoice. Lives on this router because debit/credit notes always belong to an
// invoice and financialTransaction.routes.ts is not mounted yet; move it there
// once it is.
router.patch(
  "/notes/:noteId/receive-refund",
  validate(receiveCreditNoteRefundSchema),
  receiveCreditNoteRefund,
);
// ==========================================
// 🧾 Root Supplier Invoice Routes
// ==========================================

router
  .route("/")
  .get(getAllSupplierInvoices)
  .post(validate(createSupplierInvoiceSchema), createSupplierInvoice);

router
  .route("/:id")
  .get(validate(paramIdSchema), getSupplierInvoice)
  .patch(validate(updateSupplierInvoiceSchema), updateSupplierInvoice)
  .delete(validate(deleteSupplierInvoiceSchema), deleteSupplierInvoice);

export default router;
