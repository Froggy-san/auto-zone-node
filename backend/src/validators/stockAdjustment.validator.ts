import z from "zod";
import { objectIdSchema } from "./commen";
import { ADJUSTMENT_REASONS } from "../models/stockAdjustment.model";

/**
 * WHAT ZOD CAN AND CANNOT CHECK HERE.
 *
 * Everything below is answerable from the payload alone. The rules that need
 * the PRODUCT document - does it exist, does a fractional quantity fit its
 * unit of measure, is there enough unreserved stock to take - are enforced in
 * the controller, inside the transaction, where the products have already
 * been read. See `assertQuantityFitsUnit` and `stockHolds.service`.
 */

/**
 * Multipart sends an array field as a JSON string; a JSON body sends the
 * array itself. Both have to work, and a malformed string has to come back as
 * a 400 rather than a SyntaxError escaping as a 500.
 */
const jsonArray = <T extends z.ZodTypeAny>(schema: T, label: string) =>
  z.preprocess((val, ctx) => {
    if (typeof val !== "string") return val;
    try {
      return JSON.parse(val);
    } catch {
      ctx.addIssue({ code: "custom", message: `${label} must be a JSON array.` });
      return z.NEVER;
    }
  }, schema);

/**
 * SIGNED quantity: +5 found, -3 missing, and both may appear in one document.
 * There is no magnitude floor on purpose - whether 0.5 is legal depends on the
 * product's `unitOfMeasurement`, which Zod cannot see. Zero is the one thing
 * that is always wrong.
 */
const quantitySchema = z.coerce
  .number({ message: "Quantity must be a number." })
  .refine((q) => q !== 0, {
    message:
      "Quantity must be non-zero: positive for stock found, negative for stock missing.",
  });

/**
 * Only consulted when the product has NO weighted average cost to use - i.e.
 * it was never received on a supplier invoice. Required in that case and
 * rejected when it contradicts a real WAC; see the controller for why an
 * admin may not price inventory that already has a cost basis.
 */
const unitCostSchema = z.coerce.number().min(0).optional();

export const adjustmentItemSchema = z.object({
  product: objectIdSchema,
  quantity: quantitySchema,
  /**
   * Falls back to the document-level reason. Per line because a mixed
   * adjustment has no single reason: the line that went down was "damaged",
   * the one that went up was "found".
   */
  reason: z.enum(ADJUSTMENT_REASONS).optional(),
  unitCost: unitCostSchema,
});

export const createStockAdjustmentSchema = z.object({
  body: z.object({
    // `adjustmentType` is NOT accepted: it is derived from the signs of the
    // lines in the model hook. Taking it from the client created a second
    // source of truth for something the data already says.
    reason: z.enum(ADJUSTMENT_REASONS),
    notes: z.string().optional(),

    /**
     * Save the count sheet, or send it straight for approval. Only these two:
     * `completed` and `canceled` are reached through their own endpoints,
     * which is where the stock movement and the audit stamps live.
     */
    status: z.enum(["draft", "pending_approval"]).default("pending_approval"),

    items: jsonArray(
      z
        .array(adjustmentItemSchema)
        .min(1, "An adjustment record must have atleast one item."),
      "items",
    ),
  }),
});

/**
 * PATCH, so every field is optional and an absent field means "leave it".
 *
 * `items` is a PARTIAL list and is merged by the line's own `_id`, never
 * assigned - see the controller. A line WITHOUT an `_id` is a new line, which
 * is why `product` and `quantity` are required together in that case: a
 * half-specified new line has nothing to merge into. Removing a line is
 * explicit (`removeItemIds`) rather than "leave it out of the array", because
 * the array is partial and an omission cannot mean two different things.
 */
const updateItemSchema = z
  .object({
    _id: objectIdSchema.optional(),
    product: objectIdSchema.optional(),
    quantity: quantitySchema.optional(),
    reason: z.enum(ADJUSTMENT_REASONS).optional(),
    unitCost: unitCostSchema,
  })
  .refine((item) => item._id || (item.product && item.quantity !== undefined), {
    message:
      "A new line must carry both `product` and `quantity`. To edit a line that is already on the adjustment, send its `_id`.",
  });

export const updateStockAdjustmentSchema = z.object({
  params: z.object({ id: objectIdSchema }),
  body: z.object({
    reason: z.enum(ADJUSTMENT_REASONS).optional(),
    notes: z.string().optional(),
    items: jsonArray(z.array(updateItemSchema).min(1), "items").optional(),
    removeItemIds: jsonArray(
      z.array(objectIdSchema).min(1),
      "removeItemIds",
    ).optional(),
  }),
});

/**
 * A reason is REQUIRED. Cancelling is how a write-off claim dies, and "40
 * brake pads reported missing, cancelled" with no explanation is exactly the
 * record a stock loss review cannot use.
 */
export const cancelStockAdjustmentSchema = z.object({
  params: z.object({ id: objectIdSchema }),
  body: z.object({
    cancellationReason: z
      .string()
      .trim()
      .min(3, "Say why this adjustment is being cancelled."),
  }),
});

/**
 * Reversing takes a reason and NOTHING ELSE - no lines, no costs, no
 * quantities. The whole point is that the server mirrors the original exactly:
 * anything the client could send here would be a chance to reverse something
 * other than what happened.
 */
export const reverseStockAdjustmentSchema = z.object({
  params: z.object({ id: objectIdSchema }),
  body: z.object({
    reversalReason: z
      .string()
      .trim()
      .min(3, "Say why this adjustment is being reversed."),
    notes: z.string().optional(),
  }),
});

export type CreateStockAdjustmentInputs = z.infer<
  typeof createStockAdjustmentSchema
>["body"];

export type UpdateStockAdjustmentInputs = z.infer<
  typeof updateStockAdjustmentSchema
>["body"];

export type CancelStockAdjustmentInputs = z.infer<
  typeof cancelStockAdjustmentSchema
>["body"];

export type ReverseStockAdjustmentInputs = z.infer<
  typeof reverseStockAdjustmentSchema
>["body"];
