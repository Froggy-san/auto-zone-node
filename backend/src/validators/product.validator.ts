import { z } from "zod";
import { objectIdSchema, paramIdSchema } from "./commen";
import { UNITS_OF_MEASUREMENTS } from "../models/product.model";

// 1. Define the sub-schema for the "Table" inside MoreDetails
const detailTableSchema = z.object({
  title: z.string(),
  description: z.string(),
});

// 2. Define the schema for MoreDetails itself
const moreDetailSchema = z.object({
  title: z.string().min(1, "Detail title is required"),
  description: z.string().default(""),
  table: z.array(detailTableSchema).default([]),
});

/**
 * `z.coerce.boolean()` is NOT usable for a flag that arrives over multipart:
 * it runs `Boolean(value)`, and `Boolean("false") === true`, so the string a
 * form sends for an unchecked box sets the flag instead of clearing it. Every
 * boolean on this schema has to go through here.
 */
const booleanish = z.preprocess((val) => {
  if (val === "true" || val === true) return true;
  if (val === "false" || val === false) return false;
  return val;
}, z.boolean());

// body: z.object({}) here we are telling that the createProductSchema is an object that contains the body object in it
export const createProductSchema = z.object({
  body: z.object({
    name: z.string().min(3).max(100),
    description: z.string().optional().default(""),
    listPrice: z.coerce.number().positive(),
    salePrice: z.coerce.number().positive(),
    weightedAverageCost: z.coerce.number().positive().optional(),
    unitOfMeasurement: z.enum(UNITS_OF_MEASUREMENTS).default("unit"),
    stock: z.coerce.number().int().nonnegative().optional(),
    minStockLevel: z.coerce.number().int().nonnegative().optional(),
    isAvailable: booleanish.optional(),
    /**
     * Retire the product from the catalogue instead of deleting it - the only
     * route open once any document references it. See IProduct.isArchived.
     */
    isArchived: booleanish.optional(),

    // Now expecting an array of string IDs, not numbers
    generations: z.preprocess((val) => {
      if (typeof val === "string") return JSON.parse(val);
      return val;
    }, z.array(objectIdSchema).optional()),

    // Use the sub-schema here for deep validation
    moreDetails: z.preprocess((val) => {
      if (typeof val === "string") return JSON.parse(val);
      return val;
    }, z.array(moreDetailSchema).optional()),

    productType: objectIdSchema,
    productBrand: objectIdSchema,
    category: objectIdSchema,
    productImages: z.preprocess(
      (val) => {
        if (typeof val === "string") return JSON.parse(val);
        return val;
      },
      z

        .array(
          z.object({
            imageUrl: z.string(),
            // .url(),
            filename: z.string(),
            isMain: z.boolean().optional(),
          }),
        )
        .optional(),
    ),
    mainImageName: z.string().optional().default(""),

    carMaker: objectIdSchema.nullable().optional().default(null),
    // Keep 'model' here if you want, but remember our 'carModel' clash
    // we discussed earlier. If you renamed it to carModel in the
    // Mongoose schema, change it here too!
    carModel: z.preprocess(
      (val) => (val === "" ? undefined : val),
      objectIdSchema.nullable().optional(),
    ),
    // .or(z.literal("")),
  }),
});

// ! Here we are showing you how to tell zod to convert the imagesToDelete value into an array incase it's a single string.
// ! We are not using it becasue we are using a middleware caleld 'ensureArray' instead but make note of how we used the 'z.preprocess'
export const updateProductSchema = createProductSchema.partial().extend({
  params: z.object({ id: objectIdSchema }),
  body: createProductSchema.shape.body.partial().extend({
    //     imagesToDelete: z.preprocess((val) => {
    //   if (typeof val === 'string') return [val];
    //   return val;
    // }, z.array(z.string())).optional(),
    imagesToDelete: z.preprocess((val) => {
      if (typeof val === "string") return JSON.parse(val);
      return val;
    }, z.array(z.string()).optional()),
  }),
});
