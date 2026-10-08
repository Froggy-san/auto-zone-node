import express from "express";
import {
  createCarGeneration,
  deleteCarGeneration,
  getCarGenerations,
  getCarGeneration,
  updateCarGeneration,
} from "../controllers/carGeneration.controller";
import { upload } from "../controllers/carGeneration.controller";
import { validate } from "../middleware/validateMiddleware";
import { createCarGenerationSchema } from "../validators/carGeneration.validator";
import { paramIdSchema } from "../validators/commen";
import { protect, restrictTo } from "../controllers/auth.controller";

export const router = express.Router();

router.get("/:id", validate(paramIdSchema), getCarGeneration);
router.get("/", getCarGenerations);

router.use(protect, restrictTo("admin"));
router.post(
  "/",
  upload.single("image"),
  validate(createCarGenerationSchema),
  createCarGeneration,
);

router
  .route("/:id")

  .patch(upload.single("image"), updateCarGeneration)
  .delete(deleteCarGeneration);

export default router;
