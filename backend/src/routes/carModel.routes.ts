import express from "express";
import {
  createCarModel,
  deleteCarModel,
  getCarModel,
  getCarModels,
  updateCarModel,
  upload,
} from "../controllers/carModel.controller";
import {
  createCarModelSchema,
  updateCarModelSchema,
} from "../validators/carModel.validator";
import { validate } from "../middleware/validateMiddleware";
import { paramIdSchema } from "../validators/commen";

const router = express.Router();

router
  .route("/")
  .get(getCarModels)
  .post(upload.single("image"), validate(createCarModelSchema), createCarModel);

router
  .route("/:id")
  .get(validate(paramIdSchema), getCarModel)
  .patch(upload.single("image"), validate(updateCarModelSchema), updateCarModel)
  .delete(validate(paramIdSchema), deleteCarModel);

export default router;
