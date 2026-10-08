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
