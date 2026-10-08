import express from "express";
import {
  createCarMaker,
  getCarMaker,
  getCarMakers,
  updateCarMaker,
  upload,
} from "../controllers/carMaker.controller";
import { validate } from "../middleware/validateMiddleware";
import {
  createCarMakerSchema,
  updateCarMakerSchema,
} from "../validators/carMaker.validator";
import { paramIdSchema } from "../validators/commen";
import { protect, restrictTo } from "../controllers/auth.controller";

const router = express.Router();
router.get("/:id", validate(paramIdSchema), getCarMaker);
router.get("/", getCarMakers);

router.use(protect, restrictTo("admin"));

router.patch(
  "/:id",
  upload.single("logo"),
  validate(updateCarMakerSchema),
  updateCarMaker,
);

router.post(
  "/",
  upload.single("logo"),
  validate(createCarMakerSchema),
  createCarMaker,
);

export default router;
