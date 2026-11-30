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
  /**
   * Only `.optional()`, never required here: whether it is needed depends on
   * `billedUnitCostAtReturn`, which the SERVER snapshots off the invoice line
   * and the payload does not carry. Zod checks what the payload can answer
   * alone - that the string is not blank - and the controller and the model
   * decide whether it was called for. Same division as
   * `assertQuantityFitsUnit` and the account/tender pairing.
   *
   * `.trim().min(1)` rather than plain `.optional()` so a whitespace-only
   * value cannot satisfy the requirement.
   */
  overRefundReason: z
    .string()
    .trim()
    .min(1, "Give a real reason, or leave the field out entirely.")
    .max(500)
    .optional(),
});

/**
 * A line in an UPDATE payload. `_id` is required because several lines may
 * legitimately share one `invoiceItemId` (different reasons / refund rates on
 * the same invoice line), so the invoice item cannot identify which line is
 * being edited. Create must not accept `_id` — the server mints it.
 */
export const updateSupplierReturnItemSchema = supplierReturnItemSchema.extend({
  _id: objectIdSchema.min(1, {
    message:
      "Each item in an update must carry its own _id, so the right line is edited.",
  }),
});

export const createSupplierReturnSchema = z.object({
  body: z.object({
    // NOTE: no `supplier`. The invoice already names who billed these goods,
    // so the server reads it from there. Accepting it from the client only
    // created a second source of truth to disagree with and a mismatch error
    // to return; there is no case where the refund is owed by anyone other
    // than the supplier on the original invoice.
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
    //  refundAmountReceived: z.coerce
    //   .number()
    //   .min(0, "Refund amount received cannot be negative")
    //   .default(0),
    refundMethod: z.enum(SUPPLIER_REFUND_METHODS),
    notes: z.string().trim().optional(),

    items: z.preprocess(
      (val) => {
        if (typeof val === "string") return JSON.parse(val);
        return val;
      },
      z
        .array(supplierReturnItemSchema)
        .min(1, "A return must contain at least one item"),
    ),
  }),
});

export const updateSupplierReturnDraftSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z
    .object({
      // NOTE: `supplier` and `originalInvoice` are deliberately NOT editable.
      // A draft stays bound to the invoice it was raised against; re-pointing
      // it would invalidate every quantity check already made against that
      // invoice, and send the credit to a different supplier.
      returnShippingCost: z.number().min(0, "Cannot be negative").optional(),
      totalRestockingFees: z.number().min(0, "Cannot be negative").optional(),
      refundMethod: z.enum(SUPPLIER_REFUND_METHODS).optional(),
      notes: z.string().trim().optional(),

      // A PARTIAL list: send only the lines being changed, each identified by
      // its own _id. Lines left out keep their stored values. See
      // updateSupplierReturn.
      items: z.preprocess((val) => {
        if (typeof val === "string") return JSON.parse(val);
        return val;
      }, z.array(updateSupplierReturnItemSchema).min(1, "Send at least one item, or omit the field entirely").optional()),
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
