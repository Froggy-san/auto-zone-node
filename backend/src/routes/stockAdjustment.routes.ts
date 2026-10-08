import express from "express";
import { protect, restrictTo } from "../controllers/auth.controller";
import { paramIdSchema } from "../validators/commen";
import { validate } from "../middleware/validateMiddleware";
import {
  approveStockAdjustment,
  createStockAdjustment,
} from "../controllers/stockAdjustment.controller";
import { createStockAdjustmentSchema } from "../validators/stockAdjustment.validator";

const router = express.Router();
router.use(protect, restrictTo("admin"));

router.route("/:id").patch(validate(paramIdSchema), approveStockAdjustment);

router
  .route("/")
  .post(validate(createStockAdjustmentSchema), createStockAdjustment);

export default router;
