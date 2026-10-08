import express from "express";

import { paramIdSchema } from "../validators/commen";
import {
  createProductType,
  deleteProductType,
  getProductType,
  getProductTypes,
  updateProductType,
  upload,
} from "../controllers/productType.controller";
import { validate } from "../middleware/validateMiddleware";
import {
  createProductTypeSchema,
  updateProductTypeSchema,
} from "../validators/productType.validator";

const router = express.Router();

router
  .route("/")
  .get(getProductTypes)
  .post(
    upload.single("image"),
    validate(createProductTypeSchema),
    createProductType,
  );

router
  .route("/:id")
  .get(validate(paramIdSchema), getProductType)
  .patch(
    upload.single("image"),
    validate(updateProductTypeSchema),
    updateProductType,
  )
  .delete(validate(paramIdSchema), deleteProductType);

export default router;
