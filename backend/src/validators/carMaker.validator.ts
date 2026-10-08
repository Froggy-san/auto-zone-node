import { z } from "zod";
import { paramIdSchema } from "./commen";

export const createCarMakerSchema = z.object({
  body: z.object({
    name: z
      .string()
      .min(2, { message: "Car maker name must be longer than 2 characters" })
      .max(50, "Car maker name must be less than 50 characters"),
    notes: z.string().optional().default(""),
    logo: z.string().optional().default(""),
  }),
});

export const updateCarMakerSchema = z.object({
  params: {
    id: paramIdSchema,
  },
  body: createCarMakerSchema.shape.body.partial(),
});
