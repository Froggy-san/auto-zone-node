import express from "express";
import { protect, restrictTo } from "../controllers/auth.controller";
import { paramIdSchema } from "../validators/commen";
import { validate } from "../middleware/validateMiddleware";
import {
  approveStockAdjustment,
  cancelStockAdjustment,
  createStockAdjustment,
  getAllStockAdjustments,
  getStockAdjustmentById,
  reverseStockAdjustment,
  submitStockAdjustment,
  updateStockAdjustment,
} from "../controllers/stockAdjustment.controller";
import {
  cancelStockAdjustmentSchema,
  createStockAdjustmentSchema,
  reverseStockAdjustmentSchema,
  updateStockAdjustmentSchema,
} from "../validators/stockAdjustment.validator";

const router = express.Router();
router.use(protect, restrictTo("admin"));

// Each state change is its own action, not an edit of the document. `PATCH
// /:id` read as "update this adjustment" while actually approving it, and
// `PATCH /:id` now means exactly that.
//
// NOTE: approve and cancel are both open to `admin` because that is the only
// role that exists. See the approve handler on self-approval - when a manager
// role arrives, THESE TWO LINES are where it goes.
router
  .route("/:id/approve")
  .patch(validate(paramIdSchema), approveStockAdjustment);

router
  .route("/:id/cancel")
  .patch(validate(cancelStockAdjustmentSchema), cancelStockAdjustment);

router
  .route("/:id/submit")
  .patch(validate(paramIdSchema), submitStockAdjustment);

// POST, not PATCH: this CREATES a second document - the mirror of a completed
// adjustment - rather than changing the one named in the path. It is the only
// way back from `completed`, and it still needs approving before anything
// moves. A manager role belongs on this route too.
router
  .route("/:id/reverse")
  .post(validate(reverseStockAdjustmentSchema), reverseStockAdjustment);

// No DELETE: a write-off claim that was raised and then killed is the audit
// trail, and the ADJ- number should not go missing from the sequence. Cancel
// it instead - see the controller header.
router
  .route("/:id")
  .get(validate(paramIdSchema), getStockAdjustmentById)
  .patch(validate(updateStockAdjustmentSchema), updateStockAdjustment);

router
  .route("/")
  .get(getAllStockAdjustments)
  .post(validate(createStockAdjustmentSchema), createStockAdjustment);

export default router;
