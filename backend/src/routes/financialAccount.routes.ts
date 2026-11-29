import express from "express";
import { protect, restrictTo } from "../controllers/auth.controller";
import { validate } from "../middleware/validateMiddleware";
import {
  closeFinancialAccount,
  createFinancialAccount,
  getAllFinancialAccounts,
  getFinancialAccount,
  updateFinancialAccount,
} from "../controllers/financialAccount.controller";
import {
  createFinancialAccountSchema,
  updateFinancialAccountSchema,
} from "../validators/financialAccount.validator";
import { paramIdSchema } from "../validators/commen";

const router = express.Router();

router.use(protect, restrictTo("admin"));

// Closing, not deleting: see the controller. Reopening is an ordinary PATCH
// with `isActive: true`.
router.patch("/:id/close", validate(paramIdSchema), closeFinancialAccount);

router
  .route("/:id")
  .get(validate(paramIdSchema), getFinancialAccount)
  .patch(validate(updateFinancialAccountSchema), updateFinancialAccount);

router
  .route("/")
  .get(getAllFinancialAccounts)
  .post(validate(createFinancialAccountSchema), createFinancialAccount);

export default router;
