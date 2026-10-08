import express from "express";
import { validate } from "../middleware/validateMiddleware";
import { protect, restrictTo } from "../controllers/auth.controller";
import {
  createSupplierReturnSchema,
  updateReturnStatusSchema,
  updateSupplierReturnDraftSchema,
  writeOffSupplierReturnBalanceSchema,
} from "../validators/supplierReturn.validation";
import {
  createSupplierReturn,
  deleteSupplierReturn,
  getAllSupplierReturns,
  getSupplierReturnById,
  updateReturnStatus,
  updateSupplierReturn,
  writeOffSupplierReturnBalance,
} from "../controllers/supplierReturn.controller";
import { paramIdSchema } from "../validators/commen";
const router = express.Router();
router.use(protect, restrictTo("admin"));

router.patch(
  "/:id/write-off",
  validate(writeOffSupplierReturnBalanceSchema),
  writeOffSupplierReturnBalance,
);
router.patch(
  "/:id/status",
  validate(updateReturnStatusSchema),
  updateReturnStatus,
);

router
  .route("/:id")
  .get(validate(paramIdSchema), getSupplierReturnById)
  .delete(validate(paramIdSchema), deleteSupplierReturn)
  .patch(validate(updateSupplierReturnDraftSchema), updateSupplierReturn);

router
  .route("/")
  .get(getAllSupplierReturns)
  .post(validate(createSupplierReturnSchema), createSupplierReturn);

export default router;
