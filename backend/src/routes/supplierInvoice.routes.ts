import express from "express";
import { protect, restrictTo } from "../controllers/auth.controller";
import {
  addBoughtItem,
  addInvoiceItem,
  adjustSupplierItemCost,
  createSupplierInvoice,
  deleteSupplierInvoice,
  deleteSupplierItem,
  getAllSupplierInvoices,
  getSupplierInvoice,
  shortCloseSupplierItem,
  reopenShortClosedItem,
  updateSupplierInvoice,
  updateSupplierItem,
} from "../controllers/supplierInvoice.controller";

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
  reopenShortClosedItemSchema,
} from "../validators/supplierInvoice.validator";
import { paramIdSchema } from "../validators/commen";

const router = express.Router();

// Globally protect all supplier invoice endpoints
router.use(protect, restrictTo("admin"));

// ==========================================
// 📦 Nested Invoice Item Routes
// ==========================================

// Add a brand new item to an existing invoice.
router.post("/:id/items", validate(addBoughtItemSchema), addBoughtItem);

// Same job, scoped: touches only the product on the line being added, and
// computes the freight rate with that line really in the denominator. Same
// request body. Intended to replace the route above once the frontend moves.
router.post(
  "/:id/line-items",
  validate(addBoughtItemSchema),
  addInvoiceItem,
);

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

// Undo a short-close raised in error: voids its credit note and puts the line
// back to outstanding. Refuses while any of that credit has been settled -
// reverse the ledger row first.
router.patch(
  "/:invoiceId/items/:itemId/reopen-short-close",
  validate(reopenShortClosedItemSchema),
  reopenShortClosedItem,
);

// NOTE: everything that moves money now lives on the financialTransaction
// router (/api/v1/financialTransactions), including the debit/credit note
// endpoints that were temporarily hosted here.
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
