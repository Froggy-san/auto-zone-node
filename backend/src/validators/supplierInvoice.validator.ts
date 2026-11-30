import z from "zod";
import { objectIdSchema } from "./commen";
import {
  FULLFILLMENT_STATUS_VALUES,
  SUPPLIER_INVOICE_STATUS,
  SUPPLIER_PAYMENT_STATUS_VALUES,
} from "../models/supplierInvoice.model";
import { SUPPLIER_REFUND_METHODS } from "../models/supplierReturn.model";
import { NOTE_ORIGINS } from "../models/debitCreditNote.model";

const itemSchema = z.object({
  _id: objectIdSchema,
  product: objectIdSchema,
  orderedQuantity: z.coerce
    .number()
    .positive()
    .positive("Ordered stock quantities must be greater than zero."),
  /**
   * No `.int()`. Whether a fraction is legitimate depends on the product's
   * `unitOfMeasurement` - 2.5 litres of coolant is real, 2.5 brake pads is a
   * typo - and the payload carries only an id, so this schema cannot tell.
   * `assertQuantityFitsUnit` makes that call in the controller, once the
   * product document is in hand. Forcing an integer here was arbitrary in
   * both directions: it let a fractional `orderedQuantity` through beside it,
   * and it made receiving a part-litre impossible.
   */
  receivedQuantity: z.coerce
    .number()
    .min(0, "Received stock quantities cannot be negative."),
  /**
   * `.min(0)`, not `.positive()`. `.positive()` rejected 0, which made a free
   * sample or a warranty replacement impossible to record - the admin would
   * have had to invent a price the supplier never charged. See the field on
   * the model for why zero is a legitimate cost and negative is not.
   */
  costPriceBeforeTax: z.coerce
    .number()
    .min(0, "A line cost cannot be negative. Use 0 for goods supplied free of charge."),
  discountPercentage: z.coerce.number().min(0).max(100).default(0),
  taxRatePercentage: z.coerce.number().min(0).max(100).default(14), // Matches Egyptian standard VAT rate
  // `isReturned` is deliberately NOT accepted here. It is a stored flag that
  // only the cancel path writes, and `activeLines()` reads it to take a line
  // out of the freight pool - so letting a client set it re-spreads that
  // line's freight onto the OTHER lines of the invoice, moving their WAC
  // because something happened to a different product. It also zeroed the
  // line's effective received quantity, stripping its stock off the shelf
  // outside any return document. Goods going back to a supplier are a
  // `SupplierReturn`; "nothing more is coming" is `isShortClosed`.
  // Optional strategic retail modification selectors
  newRetailPrice: z.coerce.number().positive().optional(),
  newSalePrice: z.coerce.number().positive().min(0).optional(),
  expiresAt: z.coerce.date().optional(),
  note: z.string().optional(),
});

const withPriceRefinement = <T extends z.ZodTypeAny>(schema: T) =>
  schema.superRefine((item: any, ctx) => {
    if (item.newRetailPrice === undefined || item.newSalePrice === undefined)
      return;
    if (item.newRetailPrice <= item.newSalePrice) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["newSalePrice"],
        message: "The new sale price must be lower than new retail price",
      });
    }
  });
//  .refine(
//     (item) => {
//       const orderedQuantity = item.orderedQuantity || 0;
//       return orderedQuantity <= item.quantity;
//     },
//     {
//       path: ["orderedQuantity"],
//       message: "Ordered quantity must be lower or equal to the quantity",
//     },
//   );

const createItemSchema = withPriceRefinement(
  itemSchema.omit({
    _id: true,
  }),
); // We are omitting the _id here because we are creating the invoice, the id will be present only while updating.

export const createSupplierInvoiceSchema = z.object({
  body: z.object({
    supplierId: objectIdSchema.min(1, {
      message:
        "A valid supplier ID is required to associate this invoice with a supplier.",
    }),
    shippingAndFees: z.coerce.number().default(0),
    // amountPaid: z.coerce.number().min(0).default(0),// this has been removed becasue now it's being calculated based on the financial transactions
    status: z.enum(SUPPLIER_INVOICE_STATUS).default("draft"),
    // fulfillmentStatus: z.enum(FULLFILLMENT_STATUS_VALUES).default("pending"),
    // paymentStatus: z.enum(SUPPLIER_PAYMENT_STATUS_VALUES).default("unpaid"),
    note: z.string().max(500).optional().or(z.literal("")),

    // Line items configuration array
    items: z.preprocess(
      (val) => {
        if (typeof val === "string") return JSON.parse(val);
        return val;
      },
      z
        .array(createItemSchema)
        .min(
          1,
          "An invoice submission must contain at least 1 bought product item.",
        ),
    ),
  }),
});

const updateItemSchema = itemSchema.omit({
  costPriceBeforeTax: true,
  discountPercentage: true,
  taxRatePercentage: true,
});

export const updateSupplierInvoiceSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z
    .object({
      // amountPaid: z.coerce.number().min(0).optional(),

      shippingAndFees: z.coerce.number().optional(),
      // Optional, NOT default("draft"): with a default, any edit that didn't
      // resend `status` silently reverted an approved invoice to draft and
      // removed it from the supplier's totalUnpaidInvoices.
      status: z.enum(SUPPLIER_INVOICE_STATUS).optional(),
      // fulfillmentStatus: z.enum(FULLFILLMENT_STATUS_VALUES).optional(),
      // isReturned: z.boolean().optional(),
      lastKnownUpdatedAt: z.coerce
        .date({ message: "Invalid timestamp format" })
        .optional(),
      items: z.array(updateItemSchema).optional(),
      notes: z.string().max(500).optional().or(z.literal("")),
    })
    .refine((data) => Object.keys(data).length > 0, {
      message:
        "You must provide at least one modification parameter field to update.",
    }),
});

export const addBoughtItemSchema = z.object({
  params: z.object({
    id: objectIdSchema,
    // productId: objectIdSchema,
  }),
  body: createItemSchema,
});

export const SupplierInvoiceWithItemParamsSchema = z.object({
  invoiceId: objectIdSchema,
  itemId: objectIdSchema,
});
export const updateSupplierItemSchema = z.object({
  params: SupplierInvoiceWithItemParamsSchema,
  body: itemSchema.refine((data) => Object.keys(data).length > 0, {
    message:
      "You must alter at least one item detail metric to execute this update.",
  }),
});

export const deleteSupplierItemSchema = z.object({
  params: SupplierInvoiceWithItemParamsSchema,
  body: z.object({
    shouldRemoveStock: z.coerce.boolean().optional().default(false),
  }),
});

// Reuses structural payload criteria for total invoice deletions
export const deleteSupplierInvoiceSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  // body: z.object({
  //   shouldRemoveStock: z.coerce.boolean().optional().default(false),
  // }),
});

// Short-closing a line takes no amounts: the undelivered quantity is derived
// from (orderedQuantity - receivedQuantity) server side, so the client cannot
// credit itself an arbitrary number of units.
export const shortCloseSupplierItemSchema = z.object({
  params: z.object({ invoiceId: objectIdSchema, itemId: objectIdSchema }),
  body: z.object({
    // How the supplier makes good the part you have ALREADY PAID for.
    // Whatever is still outstanding on the invoice is always offset against
    // it first; only the excess follows this choice. See the controller.
    refundMethod: z.enum(SUPPLIER_REFUND_METHODS).default("supplier_credit"),
    notes: z.string().trim().max(500).optional(),
  }),
});

/**
 * Undo a short-close raised in error. No body: this is not a correction of an
 * amount, it is a statement that the event never happened.
 */
export const reopenShortClosedItemSchema = z.object({
  params: z.object({ invoiceId: objectIdSchema, itemId: objectIdSchema }),
  body: z.object({
    notes: z.string().trim().max(500).optional(),
  }),
});

export const AdjustSupplierItemCostSchema = z.object({
  params: z.object({ invoiceId: objectIdSchema, itemId: objectIdSchema }),

  body: withPriceRefinement(
    z.object({
      // WHAT HAPPENED. Required, and deliberately without a default: the two
      // cases are indistinguishable from the numbers - a mis-keyed 100 that
      // should have been 90 looks exactly like a supplier credit of 10 per
      // unit - so a default would be the server guessing. It is stored on the
      // note as `origin`; see NOTE_ORIGINS.
      correction: z.enum(NOTE_ORIGINS, {
        message:
          "Say what happened: 'supplier_issued' if the supplier re-priced or misbilled, or 'entry_error' if we keyed the line wrong.",
      }),
      // How the supplier makes good anything left over after the invoice's
      // own outstanding balance has been offset. Only the EXCESS follows this
      // choice, and only on a credit note - the model hook clears it on a
      // debit note. See the controller.
      refundMethod: z
        .enum(SUPPLIER_REFUND_METHODS)
        .default("supplier_credit"),
      newCostPriceBeforeTax: z.coerce.number().min(0).optional(),
      newDiscountPercentage: z.coerce.number().min(0).optional(),
      newTaxPercentage: z.coerce.number().min(0).optional(),
      newRetailPrice: z.coerce.number().min(0).optional(), // Optional: Admin wants to update selling price
      newSalePrice: z.coerce.number().min(0).optional(), // Optional: Admin wants to update selling price
      notes: z.string().optional(),
    }),
  ),
});
// Infer your request body type automatically!
export type CreateSupplierInvoiceInput = z.infer<
  typeof createSupplierInvoiceSchema
>["body"];
export type UpdateSupplierInvoiceInput = z.infer<
  typeof updateSupplierInvoiceSchema
>["body"];
export type AddSupplierInvoiceItemInput = z.infer<
  typeof addBoughtItemSchema
>["body"];
export type UpdateSupplierInvoiceItemInput = z.infer<
  typeof updateSupplierItemSchema
>["body"];

export type AdjustSupplierItemCostInput = z.infer<
  typeof AdjustSupplierItemCostSchema
>["body"];

export type ShortCloseSupplierItemInput = z.infer<
  typeof shortCloseSupplierItemSchema
>["body"];

export type ReopenShortClosedItemInput = z.infer<
  typeof reopenShortClosedItemSchema
>["body"];
