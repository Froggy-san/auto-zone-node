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
export const adjustmentItemSchema = z.object({
  product: objectIdSchema,

  /**
   * SIGNED: +5 found, -3 missing, and both may appear in one document. There
   * is no magnitude floor here on purpose - whether 0.5 is legal depends on
   * the product's `unitOfMeasurement`, which Zod cannot see. Zero is the one
   * thing that is always wrong.
   */
  quantity: z.coerce
    .number({ message: "Quantity must be a number." })
    .refine((q) => q !== 0, {
      message:
        "Quantity must be non-zero: positive for stock found, negative for stock missing.",
    }),

  /**
   * Falls back to the document-level reason. Per line because a mixed
   * adjustment has no single reason: the line that went down was "damaged",
   * the one that went up was "found".
   */
  reason: z.enum(ADJUSTMENT_REASONS).optional(),

  /**
   * Only consulted when the product has NO weighted average cost to use -
   * i.e. it was never received on a supplier invoice. Required in that case
   * and rejected when it contradicts a real WAC; see the controller for why
   * an admin may not price inventory that already has a cost basis.
   */
  unitCost: z.coerce.number().min(0).optional(),
});

export const createStockAdjustmentSchema = z.object({
  body: z.object({
    // `adjustmentType` is NOT accepted: it is derived from the signs of the
    // lines in the model hook. Taking it from the client created a second
    // source of truth for something the data already says.
    reason: z.enum(ADJUSTMENT_REASONS),
    notes: z.string().optional(),

    items: z.preprocess(
      (val, ctx) => {
        // Multipart sends this as a JSON string; a JSON body sends the array
        // itself. The old version returned `undefined` for anything that was
        // not a string, so a plain JSON request failed with "expected array,
        // received undefined" - the create endpoint only worked from
        // multipart. It also let a SyntaxError escape as a 500.
        if (typeof val !== "string") return val;
        try {
          return JSON.parse(val);
        } catch {
          ctx.addIssue({
            code: "custom",
            message: "items must be a JSON array.",
          });
          return z.NEVER;
        }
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
