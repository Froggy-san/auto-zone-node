import express from "express";
import {
  createCategory,
  deleteCategroy,
  getCategories,
  getCategory,
  upload,
} from "../controllers/category.controller";
import { validate } from "../middleware/validateMiddleware";
import {
  createCategorySchema,
  updateCategorySchema,
} from "../validators/category.validator";
import { paramIdSchema } from "../validators/commen";

const router = express.Router();

router
  .route("/")
  .get(getCategories)
  .post(upload.single("image"), validate(createCategorySchema), createCategory);

router
  .route("/:id")
  .get(validate(paramIdSchema), getCategory)
  .patch(upload.single("image"), validate(updateCategorySchema), createCategory)
  .delete(validate(paramIdSchema), deleteCategroy);

export default router;
