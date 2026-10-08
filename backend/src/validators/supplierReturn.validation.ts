import { z } from "zod";
import { objectIdSchema, paramIdSchema } from "./commen";
import {
  SUPPLIER_RETURN_REASONS,
  SUPPLIER_RETURN_STATUSES,
  SUPPLIER_REFUND_METHODS,
  SUPPLIER_REFUND_STATUSES,
} from "../models/supplierReturn.model";

export const supplierReturnItemSchema = z.object({
  invoiceItemId: objectIdSchema.min(1, {
    message: "A valid invoice line item ID is required.",
  }),
  product: objectIdSchema.min(1, {
    message: "A valid product ID is required.",
  }),
  quantity: z.coerce
    .number()
    .min(0.1, "Return quantity must be greater than 0"),
  unitRefundAmount: z.coerce
    .number()
    .min(0, "Unit refund amount cannot be negative"),
  lineRestockingFee: z.coerce.number().min(0).default(0),
  reason: z.enum(SUPPLIER_RETURN_REASONS).default("defective"),
});

export const createSupplierReturnSchema = z.object({
  body: z.object({
    supplier: objectIdSchema.min(1, {
      message:
        "A valid supplier ID is required to associate this return with a supplier.",
    }),
    originalInvoice: objectIdSchema.min(1, {
      message: "A valid original invoice ID is required.",
    }),
    returnShippingCost: z.coerce
      .number()
      .min(0, "Shipping cost cannot be negative")
      .default(0),
    totalRestockingFees: z.coerce
      .number()
      .min(0, "Restocking fees cannot be negative")
      .default(0),
    refundAmountReceived: z.coerce
      .number()
      .min(0, "Refund amount received cannot be negative")
      .default(0),
    refundMethod: z.enum(SUPPLIER_REFUND_METHODS),
    notes: z.string().trim().optional(),

    items: z
      .array(supplierReturnItemSchema)
      .min(1, "A return must contain at least one item"),
  }),
});

export const updateSupplierReturnDraftSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z
    .object({
      supplier: objectIdSchema.optional(),
      originalInvoice: objectIdSchema.optional(),
      returnShippingCost: z.number().min(0, "Cannot be negative").optional(),
      totalRestockingFees: z.number().min(0, "Cannot be negative").optional(),
      refundMethod: z.enum(SUPPLIER_REFUND_METHODS).optional(),
      notes: z.string().trim().optional(),

      // If they edit the items, they must send the full, updated list
      items: z
        .array(supplierReturnItemSchema)
        .min(1, "A return must contain at least one item")
        .optional(),
    })
    .refine((data) => Object.keys(data).length > 0, {
      message: "You must provide at least one field to update",
    }),
});

export const updateReturnStatusSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    returnStatus: z.enum(SUPPLIER_RETURN_STATUSES),
    notes: z.string().optional(),
  }),
});

export const writeOffSupplierReturnBalanceSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    notes: z.string().optional(),
  }),
});

export type CreateSupplierReturnInput = z.infer<
  typeof createSupplierReturnSchema
>["body"];

export type UpdateSupplierReturnDraftInput = z.infer<
  typeof updateSupplierReturnDraftSchema
>["body"];

export type SupplierReturnItemInput = z.infer<typeof supplierReturnItemSchema>;

export type SupplierUpdateReturnStatusInput = z.infer<
  typeof updateReturnStatusSchema
>["body"];
export type WriteOffSupplierReturnInput = z.infer<
  typeof writeOffSupplierReturnBalanceSchema
>["body"];
