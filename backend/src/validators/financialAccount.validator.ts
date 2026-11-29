import z from "zod";
import {
  ACCOUNT_CLEARING_SOURCES,
  FINANCIAL_ACCOUNT_KINDS,
} from "../models/financialAccount.model";
import { objectIdSchema } from "./commen";

/**
 * `kind` and `clearingSource` are both REQUIRED and neither has a default,
 * for the same reason `adjustSupplierItemCost` demands an `origin`: the two
 * answers are indistinguishable from the outside and guessing wrong is
 * expensive in a way that is invisible until someone reconciles.
 *
 * A default `clearingSource` would be the worse of the two. Guess
 * `immediate` and a provider's takings are reported as cash in the bank from
 * the moment they are typed; guess `manual` and everything needs ticking off
 * by hand, including the till. So the admin says.
 */
const accountFields = {
  name: z
    .string()
    .trim()
    .min(2, { message: "Give the account a name you will recognise" })
    .max(100),
  kind: z.enum(FINANCIAL_ACCOUNT_KINDS),
  clearingSource: z.enum(ACCOUNT_CLEARING_SOURCES),
  externalIdentifier: z.preprocess(
    // An untouched optional input posts "", which is not an identifier.
    (val) => (typeof val === "string" && val.trim() === "" ? undefined : val),
    z.string().trim().max(120).optional(),
  ),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .length(3, { message: "Use a three-letter currency code, like EGP" })
    .optional(),
  notes: z.string().trim().max(500).optional(),
};

export const createFinancialAccountSchema = z.object({
  body: z.object(accountFields),
});

/**
 * Built from a DEFAULT-FREE base and partialled, per the Zod 4 trap in
 * CLAUDE.md: `.partial()` keeps inner `.default()`s, so a PATCH assembled
 * from a create schema that had them would overwrite fields the client never
 * sent. `isActive` is only settable here - an account is created active.
 */
export const updateFinancialAccountSchema = z.object({
  params: z.object({ id: objectIdSchema }),
  body: z
    .object({ ...accountFields, isActive: z.boolean() })
    .partial()
    .refine((body) => Object.keys(body).length > 0, {
      message: "Send at least one field to change",
    }),
});

export type CreateFinancialAccountInput = z.infer<
  typeof createFinancialAccountSchema
>["body"];
