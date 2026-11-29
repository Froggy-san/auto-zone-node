import mongoose, { Schema, Document } from "mongoose";
import { MODEL_NAMES } from "../@types/modelNames";

/**
 * A FINANCIAL ACCOUNT: a place where the garage's money actually rests, and
 * which can be RECONCILED against something outside this system.
 *
 * WHY THIS EXISTS. Every other field in the settlement detail on a
 * `FinancialTransaction` - `externalReference`, `processorTransactionId`,
 * `settlementFee`, `netCashAmount`, `clearingStatus` - exists to answer one
 * question: "can someone holding the statement find the line this row
 * describes?" That question has a second half nothing could answer before
 * this model: WHICH STATEMENT. Reconciliation is always done one account at a
 * time, against one outside source, so a ledger that cannot say where a
 * payment landed cannot be reconciled at all.
 *
 * IT IS NOT CALLED `BankAccount`, and that is not pedantry. Money rests in at
 * least three different kinds of place even in a one-branch garage, and only
 * one of them is a bank:
 *
 *   the till            cash taken over the counter    reconciled by COUNTING IT
 *   the bank account    transfers, cheques, card deposits   by the STATEMENT
 *   a processor balance charges taken but not yet paid out  by their DASHBOARD
 *
 * Naming the field `bankAccount` would be the same category error that put
 * `credit_card` (an instrument) next to `stripe` (a vendor) in one enum: a
 * name that does not cover its own value set.
 *
 * WHAT IT IS NOT. This does not make the ledger a general ledger, and an
 * account's BALANCE IS NEVER STORED HERE - it is the sum of the rows that
 * name it, the same way `unallocatedShipping` is derived and never committed.
 * A stored balance would need a reconcile endpoint and would drift, which is
 * `Supplier.availableStoreCredit`'s whole problem. A settlement log plus
 * accounts is still a settlement log; double-entry journals are a different
 * table that does not exist yet.
 */

/**
 * HOW THE ACCOUNT IS CHECKED, which is what decides which TENDERS may land in
 * it. The kind is the honest axis: you cannot hand physical notes to Stripe,
 * and a cheque cannot be dropped into a till.
 */
export const FINANCIAL_ACCOUNT_KINDS = [
  // Physical notes and coins. Reconciled by counting the drawer.
  "cash_drawer",
  // A real bank account. Reconciled against its statement. Cheques, transfers
  // and an acquirer's card deposits all land here.
  "bank",
  // A payment provider holding money on our behalf - a Stripe or Paymob
  // balance. Reconciled against their dashboard. This is NOT a bank account:
  // it is the provider OWING us, and it moves to a `bank` account later when
  // they pay out.
  "processor_balance",
] as const;

export type FinancialAccountKind = (typeof FINANCIAL_ACCOUNT_KINDS)[number];

/**
 * WHO TELLS US THE MONEY ARRIVED. Read by `deriveClearingStatus`, so that
 * adding a provider is INSERTING A DOCUMENT rather than editing a function
 * and redeploying - the mistake the old `paymentMethod === "stripe"` branch
 * was heading for.
 *
 * It is a property of the account and not of the tender because the same
 * tender clears differently depending on where it lands: a card charge into a
 * Paymob balance is settled when their webhook says so, while the same card
 * swiped on a bank terminal is settled when the deposit shows on the
 * statement. Note that the tender still has a say - a cheque is `pending`
 * whatever account it is drawn on, because there the INSTRUMENT is the
 * uncertainty. See `deriveClearingStatus`, which reads both.
 */
export const ACCOUNT_CLEARING_SOURCES = [
  // Nothing to wait for: the money is in the drawer, or it was only recorded
  // because it had already been seen on the statement.
  "immediate",
  // A person reads a statement or a deposit slip and says so. Cheques, and an
  // acquirer's batched card deposits.
  "manual",
  // A provider's webhook will say so. Nothing here moves one of these yet;
  // this is what the Stripe/Paymob integration will key on.
  "webhook",
] as const;

export type AccountClearingSource = (typeof ACCOUNT_CLEARING_SOURCES)[number];

export interface IFinancialAccount extends Document {
  name: string;
  kind: FinancialAccountKind;
  clearingSource: AccountClearingSource;
  /**
   * The provider's or bank's own name for this account - an IBAN, an account
   * number's last digits, a Stripe account id. Not an identifier this app
   * uses; it is there so the admin can tell two accounts at the same bank
   * apart when reconciling.
   */
  externalIdentifier?: string;
  currency: string;
  /**
   * Soft retirement. An account that any ledger row names can never be
   * deleted - the rows would keep their amounts and lose the name of where
   * the money went, which is the same reasoning that archives a `Product`
   * instead of deleting it. Closing an account sets this false.
   */
  isActive: boolean;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const financialAccountSchema = new Schema<IFinancialAccount>(
  {
    name: {
      type: String,
      required: [true, "An account needs a name the admin will recognise"],
      trim: true,
      maxlength: 100,
      unique: true,
    },
    kind: {
      type: String,
      enum: FINANCIAL_ACCOUNT_KINDS,
      required: true,
    },
    clearingSource: {
      type: String,
      enum: ACCOUNT_CLEARING_SOURCES,
      required: true,
    },
    externalIdentifier: { type: String, trim: true, maxlength: 120 },
    /**
     * Single-currency today, and stored rather than assumed so that a second
     * currency is a data change instead of an archaeology project. Nothing
     * converts between currencies yet; a row and its account are expected to
     * agree, which the controller can enforce when that day comes.
     */
    currency: { type: String, trim: true, uppercase: true, default: "EGP" },
    isActive: { type: Boolean, default: true },
    notes: { type: String, trim: true, maxlength: 500 },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

// The account picker on every money form reads this, and a reconciliation
// screen lists by kind.
financialAccountSchema.index({ isActive: 1, kind: 1 });

export const FinancialAccount = mongoose.model<IFinancialAccount>(
  MODEL_NAMES.FINANCIAL_ACCOUNT,
  financialAccountSchema,
);

export default FinancialAccount;
