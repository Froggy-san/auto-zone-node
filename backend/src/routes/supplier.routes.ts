import express from "express";
import { protect, restrictTo } from "../controllers/auth.controller";
import {
  createSupplier,
  deleteSupplier,
  getAllSuppliers,
  getSupplierById,
  reconcileAllSupplierBalances,
  reconcileSupplierBalances,
  updateSupplier,
} from "../controllers/supplier.controller";
import { validate } from "../middleware/validateMiddleware";
import {
  createSupplierSchema,
  updateSupplierSchema,
} from "../validators/supplier.validation";
import { paramIdSchema } from "../validators/commen";

const router = express.Router();

router.use(protect, restrictTo("admin"));

// Recompute cached balances from source documents (see supplier.controller).
router.post("/reconcile", reconcileAllSupplierBalances);
router.post(
  "/:id/reconcile",
  validate(paramIdSchema),
  reconcileSupplierBalances,
);

router
  .route("/:id")
  .get(validate(paramIdSchema), getSupplierById)
  .patch(validate(updateSupplierSchema), updateSupplier)
  .delete(validate(paramIdSchema), deleteSupplier);

router
  .route("/")
  .get(getAllSuppliers)
  .post(validate(createSupplierSchema), createSupplier);
export default router;
