import express from "express";
import { validate } from "../middleware/validateMiddleware";
import { protect, restrictTo } from "../controllers/auth.controller";

import {
  createService,
  deleteService,
  getAllServices,
  getServiceStats,
  updateService,
} from "../controllers/service.controller";
import {
  createServiceSchema,
  deleteServiceSchema,
  updateServiceSchema,
} from "../validators/service.validator";

const router = express.Router();

router.use(protect);
router.use(restrictTo("admin"));

router.get("/stats", getServiceStats);
router
  .route("/:id")
  .patch(validate(updateServiceSchema), updateService)
  .delete(validate(deleteServiceSchema), deleteService);

router
  .route("/")
  .get(getAllServices)
  .post(validate(createServiceSchema), createService);

export default router;
