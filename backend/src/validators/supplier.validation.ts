import z from "zod";
import { objectIdSchema } from "./commen";
import { SUPPLIER_STATUSES } from "../models/supplier.model";

// No defaults in the base: `.partial()` in Zod 4 still applies inner defaults,
// so a PATCH that omitted `status` used to silently reset it to "active".
//
// totalUnpaidInvoices / availableStoreCredit are deliberately absent. They are
// maintained by supplierBalance.service only; Zod strips unknown keys, so a
// client can't set them through create/update.
const supplierBaseSchema = z.object({
  name: z
    .string()
    .min(4, { message: "Supplier name has to be more than 4 characters" }),
  contactPerson: z.string(),
  email: z.email(),
  phone: z
    .string()
    .min(5, { message: "Invaild phone number for the supplier" }),
  address: z.object({
    street: z.string(),
    city: z.string(),
    state: z.string(),
    zipCode: z.string(),
    country: z.string(),
  }),
  taxId: z.string(),
  status: z.enum(SUPPLIER_STATUSES),
});

export const supplierSchema = supplierBaseSchema.extend({
  status: z.enum(SUPPLIER_STATUSES).default("active"),
});

export const createSupplierSchema = z.object({
  body: supplierSchema,
});

export const updateSupplierSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: supplierBaseSchema.partial(),
});

export type createSupplierSchemaInputs = z.infer<
  typeof createSupplierSchema
>["body"];

export type updateSupplierSchemaInputs = z.infer<
  typeof updateSupplierSchema
>["body"];
