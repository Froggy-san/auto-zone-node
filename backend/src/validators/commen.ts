import mongoose from "mongoose";
import z from "zod";

// Helper for ObjectId validation to keep code DRY (Don't Repeat Yourself)
export const objectIdSchema = z
  .string()
  .refine((val) => mongoose.Types.ObjectId.isValid(val), {
    message: "Invalid ID format",
  });

export const paramIdSchema = z.object({
  params: z.object({ id: objectIdSchema }),
});

export const objectIdArraySchema = z.array(objectIdSchema).optional();

export const deleteMultipleIdsSchema = z.object({
  body: z
    .object({
      ids: objectIdArraySchema,
    })
    .refine((data) => data.ids && data.ids.length > 0, {
      message: "At least one ID must be provided",
    }),
});
export const paginationSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(10),
});

/**
 * A BOOLEAN THAT SURVIVES A FORM POST. Never `z.coerce.boolean()`: coercion
 * runs `Boolean(value)` and `Boolean("false") === true`, so the string a
 * multipart form sends for an unchecked box SETS the flag instead of clearing
 * it - which means the flag can never be turned off through the API.
 *
 * Anything that is not a recognisable boolean is passed through untouched, so
 * `z.boolean()` reports it rather than silently accepting a truthy value.
 */
export const booleanish = z.preprocess((val) => {
  if (val === "true" || val === true) return true;
  if (val === "false" || val === false) return false;
  return val;
}, z.boolean());

export const carray = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((val) => {
    if (typeof val === "string") return [val];
    return val;
  }, z.array(schema));
