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

// No DELETE: a return carries a number from the moment it is drafted, and a
// gap in a numbered sequence raised against a supplier is what an audit asks
// about. Cancel it instead - see deleteSupplierReturn for the full reasoning
// and for why numbering it later is the worse fix.
router
  .route("/:id")
  .get(validate(paramIdSchema), getSupplierReturnById)
  .patch(validate(updateSupplierReturnDraftSchema), updateSupplierReturn);

router
  .route("/")
  .get(getAllSupplierReturns)
  .post(validate(createSupplierReturnSchema), createSupplierReturn);

export default router;
