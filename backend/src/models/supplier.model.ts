import mongoose, { Document, Schema } from "mongoose";
import { MODEL_NAMES } from "../@types/modelNames";

export const SUPPLIER_STATUSES = ["active", "inactive"] as const;
export type SupplierStatus = (typeof SUPPLIER_STATUSES)[number];

/**
 * A vendor the garage buys parts from.
 *
 * BALANCE FIELDS — READ BEFORE WRITING TO THEM
 * --------------------------------------------
 * `totalUnpaidInvoices` and `availableStoreCredit` are a denormalized CACHE of
 * numbers that can always be recomputed from the source documents (invoices,
 * returns, debit/credit notes). They exist only so supplier lists and profiles
 * can show balances without running an aggregation on every read.
 *
 * Never `$inc`/`$set` them directly from a controller. Go through
 * `src/services/supplierBalance.service.ts`:
 *   - `syncSupplierBalances()`       after any change to an invoice/return/note
 *   - `consumeSupplierStoreCredit()` when paying with store credit (guarded)
 *   - `recalcSupplierBalances()`     to force a full recompute (reconcile)
 *
 * Both fields are also excluded from the create/update Zod schemas, so they
 * can't be set by the client.
 */
export interface ISupplier extends Document {
  name: string;
  contactPerson?: string;
  email?: string;
  phone?: string;
  address?: {
    street?: string;
    city?: string;
    state?: string;
    zipCode?: string;
    country?: string;
  };
  taxId?: string;

  /**
   * Accounts payable — what the garage still OWES this supplier (gross of
   * store credit):
   *   Σ (grandTotal − amountPaid) over APPROVED invoices
   * + Σ (totalAmount − amountSettled) over open DEBIT notes
   */
  totalUnpaidInvoices: number;

  /**
   * Store credit — value the SUPPLIER owes the garage, spendable against any
   * of this supplier's invoices:
   *   Σ (grandTotalRefund − creditApplied) over COMPLETED `supplier_credit` returns
   * + Σ (totalAmount − amountSettled)      over open CREDIT notes
   */
  availableStoreCredit: number;

  /**
   * Cash the SUPPLIER still owes the garage and is paying back as money, not
   * as credit:
   *   Σ (grandTotalRefund − refundAmountReceived) over COMPLETED cash-like returns
   * + Σ (totalAmount − amountSettled)             over open cash-refund CREDIT notes
   *
   * Kept apart from `availableStoreCredit` on purpose: store credit can be
   * spent on the next invoice, this cannot — it has to arrive first. Recorded
   * by `receiveSupplierRefund` and `receiveCreditNoteRefund`.
   */
  pendingSupplierRefunds: number;

  /** Virtual: totalUnpaidInvoices − availableStoreCredit (what you'd actually hand over). */
  readonly netPayable: number;

  status: SupplierStatus;
  createdAt: Date;
  updatedAt: Date;
}

const supplierSchema = new Schema<ISupplier>(
  {
    name: {
      type: String,
      required: true,
      unique: true,
    },
    contactPerson: {
      type: String,
    },
    email: {
      type: String,
    },
    phone: {
      type: String,
    },
    address: {
      street: String,
      city: String,
      state: String,
      zipCode: String,
      country: String,
    },
    taxId: {
      type: String, // Useful for official garage accounting/tax reporting
    },

    // See the interface docs above — cache fields, maintained by the balance service only.
    totalUnpaidInvoices: { type: Number, default: 0 }, // What WE owe the supplier
    availableStoreCredit: { type: Number, default: 0 }, // What the SUPPLIER owes us, as spendable credit
    pendingSupplierRefunds: { type: Number, default: 0 }, // What the SUPPLIER owes us in CASH, not yet arrived

    status: {
      type: String,
      enum: SUPPLIER_STATUSES,
      default: "active",
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

// Net position for the UI. Can be negative when credit exceeds what's owed
// (i.e. the supplier owes us overall).
supplierSchema.virtual("netPayable").get(function (this: ISupplier) {
  const net =
    (this.totalUnpaidInvoices || 0) - (this.availableStoreCredit || 0);
  return Number(net.toFixed(2));
});

export const Supplier = mongoose.model<ISupplier>(
  MODEL_NAMES.SUPPLIER,
  supplierSchema,
);
