import z from "zod";
import { objectIdSchema } from "./commen";
import {
  ADJUSTMENT_REASONS,
  ADJUSTMENT_TYPES,
} from "../models/stockAdjustment.model";

export const adjustmentItemSchema = z.object({
  product: objectIdSchema,
  quantity: z.coerce.number().min(0.1, {
    message: "Quantity that is being adjusted must be greater than 0",
  }),
});

export const createStockAdjustmentSchema = z.object({
  body: z.object({
    adjustmentType: z.enum(ADJUSTMENT_TYPES),
    reason: z.enum(ADJUSTMENT_REASONS),
    notes: z.string().optional(),

    items: z.preprocess(
      (val) => {
        if (typeof val === "string") return JSON.parse(val);
      },
      z
        .array(adjustmentItemSchema)
        .min(1, "An adjustment record must have atleast one item."),
    ),
  }),
});

export type CreateStockAdjustmentInputs = z.infer<
  typeof createStockAdjustmentSchema
>["body"];
