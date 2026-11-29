import mongoose, { Schema, Document, Types } from "mongoose";
import { MODEL_NAMES, ReferenceType } from "../@types/modelNames";
import {
  AccountClearingSource,
  FinancialAccount,
  FinancialAccountKind,
} from "./financialAccount.model";

/**
 * WHAT A FINANCIAL TRANSACTION IS
 * -------------------------------
 * One row = one SETTLEMENT event against a document (an invoice, a debit
 * note, a supplier return, a service ticket). `paymentMethod` says whether
 * that settlement actually moved money:
 *
 *   - CASH_PAYMENT_METHODS   -> real money in/out. These are the only rows a
 *                               cash-flow / bank-reconciliation report may sum.
 *   - "supplier_credit"      -> NO cash moved. Store credit (from a supplier
 *                               return or a credit note) was spent to settle an
 *                               invoice. `appliedCreditDocumentType/Id` MUST
 *                               say which credit document was drawn down.
 *   - "write_off"            -> NO cash moved. A small balance was forgiven to
 *                               close a document.
 *
 * NOT recorded here: creating store credit (a completed supplier_credit
 * return or a new credit note). That's an asset, not a settlement — the
 * return/note document is the record. It reaches the ledger later, when it is
 * spent.
 *
 * Debit notes are not a payment method: they increase what we owe and are
 * PAID with one of the methods below.
 */
/**
 * THE TENDER: WHAT THE PAYER ACTUALLY HANDED OVER.
 *
 * Every value here names an INSTRUMENT, never a vendor and never a channel.
 * That rule is the whole design, and it was learned the hard way: this list
 * used to carry `credit_card` (an instrument) beside `stripe` (a company),
 * which meant a card payment had two possible homes and the choice between
 * them carried no information. Who MOVED the money is the account the row
 * names (`account` -> `FinancialAccount`), where "Stripe balance" and "CIB
 * current account" are documents an admin can add - so a new provider is
 * DATA, not an enum value plus a new branch in every report.
 *
 * The test for admitting a value here: could the payer do this without
 * knowing which company we bank with? Cash, a card, a wallet, a transfer and
 * a cheque all pass. "Stripe" and "Paymob" fail, and that is why they are
 * gone.
 *
 * WHY THAT MATTERS MORE THAN IT LOOKS. A provider like Paymob fronts several
 * genuinely different tenders at once - a card, a mobile wallet, a kiosk
 * reference the customer pays CASH against, and an installment plan where a
 * LENDER pays us and the customer owes them. One value named for the provider
 * would collapse four counterparties, four fee rates and four settlement
 * behaviours into one indistinguishable label.
 */
export const FINANCIAL_PAYMENT_METHODS = [
  // Physical notes over the counter, or handed to a supplier.
  "cash",
  // Any card: chip, swipe, tap, online checkout, a payment link. The channel
  // is not recorded because nothing here branches on it; what does differ -
  // when it settles - follows the ACCOUNT it lands in.
  "card",
  // A digital/mobile wallet: Vodafone Cash, Orange Money, PayPal, Apple Pay.
  // Not a card, even when a card funds it: the money reaches us from the
  // wallet operator, so they are the counterparty and their balance or
  // payout is what reconciles.
  "wallet",
  // A push between bank accounts - a transfer, an instant payment, a deposit.
  "bank_transfer",
  // A written instrument, and the only tender whose own uncertainty outlives
  // the handover: it can bounce. See `clearingStatus`.
  "cheque",
  "supplier_credit", // Spending store credit (a SupplierReturn or credit DebitCreditNote)
  "write_off", // Small balance forgiven to close a document (accounting only)
] as const;

export type FinancialPaymentMethod = (typeof FINANCIAL_PAYMENT_METHODS)[number];

/** Methods where money actually changes hands. Use these for any cash report. */
export const CASH_PAYMENT_METHODS = [
  "cash",
  "card",
  "wallet",
  "bank_transfer",
  "cheque",
] as const satisfies readonly FinancialPaymentMethod[];

/** Methods that settle a document without moving money. */
export const NON_CASH_PAYMENT_METHODS = [
  "supplier_credit",
  "write_off",
] as const satisfies readonly FinancialPaymentMethod[];

/**
 * Tenders where a MACHINE issues an id for the payment - a card terminal, a
 * gateway, a wallet operator. These are the only methods that may carry a
 * `processorTransactionId`, because that field's unique index is an
 * idempotency guarantee and a unique index is only safe over values nobody
 * types. Everything else identifies itself through `externalReference`, which
 * is deliberately non-unique for exactly that reason.
 *
 * Keyed on the TENDER rather than on the account's kind, because the id comes
 * from whoever authorised the payment, not from where the money came to rest:
 * a card swiped on a bank terminal deposits straight into a `bank` account
 * and still has a slip with a transaction id on it.
 */
export const PROCESSOR_PAYMENT_METHODS = [
  "card",
  "wallet",
] as const satisfies readonly FinancialPaymentMethod[];

export const isProcessorPaymentMethod = (method: string) =>
  (PROCESSOR_PAYMENT_METHODS as readonly string[]).includes(method);

export type CashPaymentMethod = (typeof CASH_PAYMENT_METHODS)[number];

export const isCashPaymentMethod = (
  method: string,
): method is CashPaymentMethod =>
  (CASH_PAYMENT_METHODS as readonly string[]).includes(method);

/**
 * CLEARING: whether the money this row describes has actually settled at the
 * bank. RECORDED IS NOT THE SAME AS SETTLED.
 *
 * - pending          recorded, not money yet. A cheque in someone's hands.
 * - cleared          the bank has it (or it took it). Counts as cash.
 * - failed           it did not settle - a bounced cheque, a returned
 *                    transfer. The row is also REVERSED; see
 *                    `markTransactionBounced`.
 * - not_applicable   no bank was ever involved (`supplier_credit`,
 *                    `write_off`), so there is nothing to clear. Same idea as
 *                    the unused tracker on a `SupplierReturn`.
 */
export const CLEARING_STATUSES = [
  "pending",
  "cleared",
  "failed",
  "not_applicable",
] as const;

export type ClearingStatus = (typeof CLEARING_STATUSES)[number];

/**
 * THE DEFAULT A NEW ROW GETS, derived from the TENDER and the ACCOUNT - never
 * taken from the client, for the same reason `StockAdjustment.adjustmentType`
 * is derived: the data already says it.
 *
 * IT TAKES BOTH, because neither alone can answer the question. The question
 * is "who will tell us this money arrived?", and:
 *
 *   - A CHEQUE is `pending` whatever account it is drawn on, because there
 *     the INSTRUMENT carries the uncertainty: it is in someone else's hands,
 *     cashable, and it can be returned. The account has no say.
 *   - A CARD is `pending` or settled depending entirely on WHERE IT LANDS.
 *     Swiped on a bank terminal, the acquirer batches the day and deposits to
 *     the bank - a person ticks that off a statement (`manual`). Taken
 *     through Stripe or Paymob, their webhook will say so (`webhook`). Same
 *     tender, same card, different answer.
 *   - CASH and a BANK TRANSFER are settled on arrival, the latter because of
 *     HOW it is recorded rather than how fast banks are: the admin types it
 *     in after seeing it on the statement, so it had already settled before
 *     a row existed.
 *
 * This is why `clearingSource` lives on `FinancialAccount`: adding Paymob is
 * then INSERTING A DOCUMENT, not editing this function and redeploying. The
 * old implementation branched on `method === "stripe"`, which is exactly the
 * shape that does not survive a second provider.
 *
 * WHAT IS STILL A COMPROMISE, NAMED RATHER THAN HIDDEN. An account whose
 * `clearingSource` is `webhook` gets `pending` here, which is honest - and
 * nothing can currently move it off, because no webhook handler exists yet.
 * Until one does, seed those providers' accounts as `manual` so an admin can
 * clear them from the payout, or their takings are invisible to every cash
 * report for ever. `manual` is the safe setting; `webhook` is the promise
 * that something will arrive to honour it.
 */
export const deriveClearingStatus = (
  method: string,
  accountClearingSource?: AccountClearingSource,
): ClearingStatus => {
  // No bank, no till, no provider was involved, so there is nothing to clear.
  if (!isCashPaymentMethod(method)) return "not_applicable";

  // The instrument's own uncertainty outranks the account's.
  if (method === "cheque") return "pending";

  // Unknown account (a row written before the account was required, or a
  // caller that did not populate it) falls back to the old behaviour rather
  // than guessing `pending`, which would hide the money.
  if (!accountClearingSource) return "cleared";

  return accountClearingSource === "immediate" ? "cleared" : "pending";
};

/**
 * THE FILTER EVERY CASH REPORT MUST USE. Exported as one object so the rule
 * cannot be half-remembered: filtering on `CASH_PAYMENT_METHODS` alone counts
 * an uncleared cheque as money in the bank from the moment it is typed, which
 * is the same error as booking a receivable the counterparty has not accepted.
 */
export const clearedCashFilter = () => ({
  paymentMethod: { $in: [...CASH_PAYMENT_METHODS] },
  clearingStatus: "cleared" as const,
});

/**
 * - income      money IN from a customer (service payments, parts sold)
 * - expense     money OUT to settle something we owe (supplier invoice, debit note)
 * - refund_in   money coming BACK to us — reversal of a purchase (supplier refund).
 *               NOT income: it must not inflate revenue.
 * - refund_out  money going BACK to a customer — reversal of a sale.
 */
export const TRANSACTION_TYPES = [
  "income",
  "expense",
  "refund_in",
  "refund_out",
] as const;

export type TransactionType = (typeof TRANSACTION_TYPES)[number];

/** The only document types store credit can be drawn from. */
export const CREDIT_DOCUMENT_TYPES = [
  MODEL_NAMES.DEBIT_CREDIT_NOTE,
  MODEL_NAMES.SUPPLIER_RETURN,
] as const;
export type CreditDocumentType = (typeof CREDIT_DOCUMENT_TYPES)[number];

export interface IFinancialTransaction extends Document {
  transactionType: TransactionType;
  amount: number;
  paymentMethod: FinancialPaymentMethod;
  referenceType: ReferenceType; // The document being SETTLED (invoice, note, return, service)
  referenceId: mongoose.Types.ObjectId;

  // ---> STORE CREDIT <---
  // Only for paymentMethod === "supplier_credit": the credit document the
  // value was DRAWN FROM. referenceId is what it was spent ON.
  appliedCreditDocumentType?: CreditDocumentType;
  appliedCreditDocumentId?: mongoose.Types.ObjectId;
  /**
   * REVERSAL LINK. The ledger is append-only: a mistake is never deleted or
   * edited, it is cancelled by a mirror row.
   *
   *  - on the mirror row: `reversalOf` points at the row being cancelled.
   *  - on the original:   `reversedByTransaction` points at the mirror row,
   *    which is also what stops it being reversed twice.
   *
   * See `reverseFinancialTransaction`.
   */
  reversalOf?: mongoose.Types.ObjectId;
  reversedByTransaction?: mongoose.Types.ObjectId;

  // ---> SETTLEMENT DETAIL <---
  // See the SETTLEMENT DETAIL block above the schema for why these exist.
  /**
   * The counterparty's own identifier for this movement: the bank's
   * transaction reference, the cheque number, the transfer confirmation code.
   * HUMAN-ENTERED and deliberately NOT unique - two banks can issue the same
   * cheque number, and the same reference can legitimately appear on a payment
   * and on its later correction. Required for `cheque`, because a cheque
   * without its number cannot be traced, stopped, or matched when it clears.
   */
  externalReference?: string;
  /**
   * The payment processor's id for the charge (Stripe `pi_...` / `ch_...`, a
   * card terminal's transaction id). MACHINE-GENERATED, globally unique, and
   * never typed by hand - which is what makes it safe to enforce uniqueness
   * on, and that uniqueness is the IDEMPOTENCY KEY: a webhook can deliver the
   * same `charge.succeeded` twice, and the second insert must fail rather than
   * record the payment again. Never copy it onto a reversal mirror row - the
   * mirror is a different movement and would collide with the original.
   */
  processorTransactionId?: string;
  /**
   * THE FEE WE BORE TO MOVE THIS MONEY, whoever charged it - a card or Stripe
   * percentage, a wire charge, a cheque handling fee. Not named for the
   * processor on purpose: a bank transfer fee is the same fact and has the
   * same consequence, which is that `amount` and what the bank shows DISAGREE.
   *
   * ONLY WHAT WE PAID. If the counterparty bore the fee it is not recorded
   * here at all - it was never our money and never touched our account.
   *
   * `amount` always stays the figure that SETTLES the document. The fee never
   * reduces it, because the supplier was paid in full and the customer's
   * ticket is cleared in full; the fee is a separate cost of having moved the
   * money. It is captured here, not as its own `expense` row, for the reason
   * in the SETTLEMENT DETAIL block: a bank charge settles no document with
   * anybody, and this table is a settlement log. Summing it over a period is
   * the bank-charges figure.
   */
  settlementFee: number;
  /**
   * WHETHER THIS MONEY HAS ACTUALLY SETTLED AT THE BANK - see
   * `CLEARING_STATUSES`. Derived from `paymentMethod` on insert by the
   * pre("validate") hook and moved afterwards only by the two clearing
   * endpoints, never by the client.
   *
   * WHY A ROW EXISTS BEFORE THE MONEY CLEARS AT ALL. The alternative - record
   * nothing until the cheque clears - is worse in three ways, and all three
   * are the reasons real ledgers do it this way:
   *
   *  1. Handing over the cheque DISCHARGES the obligation. The invoice is
   *     settled as far as the supplier is concerned, so an unrecorded cheque
   *     leaves it reading unpaid and invites the admin to pay it a second
   *     time.
   *  2. The cheque is a real instrument out of our chequebook, in someone
   *     else's hands, cashable. Not recording it means the system has no idea
   *     what has been committed.
   *  3. "Outstanding cheques" is a standard bank-reconciliation line - book
   *     balance minus cheques not yet presented IS the bank balance. That
   *     report is impossible if unpresented cheques are not in the books.
   *
   * So the row is written when the money moves commercially, and this field
   * carries the fact that the bank has not caught up. Cash reports filter on
   * `clearedCashFilter()`; the outstanding-cheques report is the `pending`
   * rows.
   */
  /**
   * WHERE THE MONEY LANDED - the till, a bank account, a provider's balance.
   * See `FinancialAccount`; this is the half of "can someone holding the
   * statement find this row?" that says WHICH STATEMENT.
   *
   * Required wherever cash moved and ABSENT on `supplier_credit` /
   * `write_off`, the same shape as `clearingStatus: "not_applicable"`: no
   * money rested anywhere, so naming an account would be a claim that
   * something arrived there.
   */
  account?: Types.ObjectId;
  clearingStatus: ClearingStatus;
  /**
   * WHEN IT CLEARED, and only that - a failed row never gets a date here.
   * That is deliberate rather than lazy: a bounce IS a reversal, so the date
   * the bank returned the money is the `transactionDate` of the mirror row
   * that `reversedByTransaction` points at. Keeping one date in one place
   * means the two can never disagree about when the money came back.
   */
  clearedAt?: Date;
  /**
   * What the bank statement will show for this row.
   *
   * THE FEE'S SIGN FOLLOWS THE DIRECTION OF THE MONEY, not the payment
   * method. Money coming IN arrives short of what was settled
   * (`amount - fee`): a customer pays 1,000 by card and 971 lands. Money
   * going OUT leaves heavier than what was settled (`amount + fee`): the
   * supplier is paid 1,000 by wire and 1,005 leaves the account, because the
   * bank takes its charge from us on top rather than out of what they get.
   * Subtracting in both directions - which is what this did at first - makes
   * an outbound fee look like a discount and puts the bank 2x the fee out.
   *
   * STORED, NOT A VIRTUAL, AND THAT IS ONLY SAFE BECAUSE THE LEDGER IS
   * APPEND-ONLY. A derived value goes stale when its inputs change underneath
   * it, which is exactly why `unallocatedShipping` must never be committed and
   * why `Supplier.availableStoreCredit` needs a reconcile endpoint. Here the
   * inputs CANNOT change: rows are never edited or deleted, and a mistake is
   * cancelled by a mirror row. So there is no drift to defend against, and
   * storing it buys three things a virtual cannot give:
   *
   *  - it is FILTERABLE and SORTABLE through the ordinary query contract
   *    (`?netCashAmount[gte]=1000`), because `find` queries database fields;
   *  - it can be INDEXED, which a reconciliation screen matching statement
   *    lines by amount actually needs;
   *  - it sums with a plain `$group` instead of repeating the direction
   *    `$cond` in every pipeline that ever touches cash.
   *
   * WRITTEN ONLY BY THE pre("validate") HOOK, never accepted from the client:
   * it is a restatement of fields the row already holds, so a value sent in
   * could only ever contradict them. The hook also means the figure cannot go
   * missing on the two `insertMany` paths, since Mongoose validates every
   * document it inserts.
   *
   * Normally positive. It goes NEGATIVE in one real case - an inbound
   * settlement whose fee exceeds it, a 1.00 payment against a 2.50 flat
   * charge - and that is a true statement about the bank: the account went
   * down on a payment received. There is deliberately no `min: 0` lying about
   * it.
   */
  netCashAmount: number;

  description: string;
  /**
   * The VALUE DATE - when the money moved as far as the counterparty is
   * concerned, which is not when the row was typed. A cheque written on the
   * 1st, entered on the 5th and cleared by the bank on the 8th has three
   * different dates; `createdAt` is the third of those and bank
   * reconciliation matches on this one. Defaults to now, so an entry made the
   * same day needs no thought. (Not settable through the API yet - the pay
   * endpoints do not accept it.)
   */
  transactionDate: Date;
  notes: string;
  recordedBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * SETTLEMENT DETAIL - WHY A ROW NEEDS MORE THAN AN AMOUNT AND A METHOD
 * -------------------------------------------------------------------
 * A ledger row RECORDS a movement that happened elsewhere; it never performs
 * one. Nothing here moves money - the cash was handed over, the transfer was
 * made in the bank's own app, the card was swiped on a terminal. So the test
 * of whether a row is good enough is not "does it add up" but "can someone
 * sitting with the bank statement find the line this row describes?"
 *
 * `amount` + `paymentMethod` + `recordedBy` cannot answer that. Fourteen rows
 * reading "bank_transfer 1,000" against fourteen statement lines reading
 * "1,000" match in 14! ways, none of them checkable. What makes a pair
 * matchable is the counterparty's own identifier for the movement, which is
 * why `externalReference` / `processorTransactionId` exist - and they differ
 * in exactly one respect that matters: one is typed by a person and may
 * repeat, the other is issued by a machine and must not.
 *
 * Two things are DELIBERATELY not modelled yet:
 *
 *  - THE PROVIDER'S OWN OBJECTS. A Stripe or Paymob charge, intent, payout and
 *    webhook event log belong in their own collection, with the ledger row
 *    merely naming the charge. The reconciliation key, the fee, the account
 *    and clearing did not need those decisions, which is why they landed
 *    first. Note that for a provider the match is really row -> PAYOUT ->
 *    statement: many charges settle as one bank deposit on a later date, a
 *    grouping that neither `clearingStatus` nor a single `account` can
 *    express by itself. The `account` field points at where that goes - a
 *    payout is a movement between two `FinancialAccount`s.
 *  - THE FEE AS A COST. `settlementFee` is captured so the net is derivable,
 *    but it is not yet booked as an expense of its own, because that is a P&L
 *    journal entry and this table is a settlement log, not a general ledger.
 *    Summing the column over a period is the bank-charges figure meanwhile.
 *  - PASSING THE FEE ON. A surcharge the CUSTOMER pays is not a fee field at
 *    all - it is money they owe, so it belongs on the service ticket as a
 *    `serviceFee` line, which raises `grandTotal` and is then settled like any
 *    other part of it. Putting a surcharge in `settlementFee` would settle the
 *    ticket for less than the customer actually handed over and leave the
 *    difference nowhere. See the note on that field.
 */
/**
 * A blank string means "nothing was entered", so store nothing. Mongoose
 * leaves an `undefined` path out of the document entirely, which is what keeps
 * it out of a sparse index - and for `processorTransactionId` that is not
 * tidiness but the idempotency guarantee itself; see the setter there.
 * Whitespace-only counts as blank, since `trim` is applied as a setter too and
 * the order of the two is not worth relying on.
 */
const blankToUndefined = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const financialTransactionSchema = new Schema<IFinancialTransaction>(
  {
    transactionType: {
      type: String,
      enum: Object.values(TRANSACTION_TYPES),
      required: true,
    },
    amount: { type: Number, required: true, min: 0.01 },
    paymentMethod: {
      type: String,
      enum: Object.values(FINANCIAL_PAYMENT_METHODS),
      required: true,
    },
    /**
     * THE ACCOUNT THE MONEY RESTED IN. Required exactly where cash moved, by
     * the same conditional-required pattern as `externalReference` on a
     * cheque - and for the same reason it sits on the model rather than in
     * Zod: the method is chosen PER PAYMENT LINE, so one invoice settled
     * part by cheque and part by store credit has one line that needs an
     * account and one that must not have one.
     *
     * A row with no account is UNATTRIBUTABLE: it carries an amount and a
     * method and cannot be matched against anything in the outside world,
     * which defeats every other field in the settlement detail. That is why
     * this is required rather than optional-and-usually-filled.
     */
    account: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.FINANCIAL_ACCOUNT,
      required: function (this: IFinancialTransaction) {
        return isCashPaymentMethod(this.paymentMethod);
      },
      validate: {
        validator: function (this: any, value: unknown) {
          // Present on a method where nothing moved is the error worth
          // catching: it claims money arrived somewhere when none did.
          if (!value) return true;
          return isCashPaymentMethod(this.paymentMethod);
        },
        message:
          "Store credit and write-offs move no money, so no account can have received it - leave `account` off those payment lines.",
      },
    },
    referenceType: {
      type: String,
      // This automatically extracts all the string values from your constants object
      // ["financialTransaction", "supplier", "supplierReturn", ...]
      enum: Object.values(MODEL_NAMES),
      required: true,
    },
    referenceId: {
      type: Schema.Types.ObjectId,
      required: true,
      refPath: "referenceType", // This is the Mongoose magic!
    },

    // ---> NEW ERP FIELDS FOR STORE CREDIT LOGIC <---
    appliedCreditDocumentType: {
      type: String,
      // You can pay using a (credit) DebitCreditNote OR a SupplierReturn
      enum: CREDIT_DOCUMENT_TYPES,
      // Required exactly when paying with store credit, so every credit spend
      // is traceable to the document it came from.
      required: function (this: IFinancialTransaction) {
        return this.paymentMethod === "supplier_credit";
      },
    },
    appliedCreditDocumentId: {
      type: Schema.Types.ObjectId,
      refPath: "appliedCreditDocumentType",
      required: function (this: IFinancialTransaction) {
        return this.paymentMethod === "supplier_credit";
      },
    },

    // Reversal links — see IFinancialTransaction.reversalOf.
    reversalOf: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.FINANCIAL_TRANSACTION,
    },
    reversedByTransaction: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.FINANCIAL_TRANSACTION,
    },

    // ---> SETTLEMENT DETAIL <---
    externalReference: {
      type: String,
      trim: true,
      maxlength: 120,
      // "" is not a reference, it is an empty form field. See the setter on
      // processorTransactionId below for why this matters there; here it is
      // only to keep junk out of the reconciliation index.
      set: blankToUndefined,
      // The cheque number is the cheque's identity: a row saying "cheque,
      // 4,200" matches nothing on a statement and cannot be chased if it
      // bounces. Bank transfers are deliberately NOT required - in practice
      // the reference is often read off the statement days later - but the
      // field is there to take it, and tightening this to include
      // "bank_transfer" is a one-line change if the garage wants the
      // discipline.
      required: function (this: IFinancialTransaction) {
        return this.paymentMethod === "cheque";
      },
    },
    processorTransactionId: {
      type: String,
      trim: true,
      /**
       * EMPTY STRING -> ABSENT, AND THIS GUARDS THE IDEMPOTENCY INDEX.
       *
       * `sparse` skips documents where the path is MISSING - it knows nothing
       * about empty values. An empty string is a value that is present, so it
       * gets an index entry, and a unique index then treats every `""` as the
       * same key: the SECOND ordinary cash payment submitted with
       * `processorTransactionId: ""` fails with E11000 and the admin is told
       * there is a duplicate charge that does not exist. The same trap
       * applies to an explicit `null`.
       *
       * A form posting an untouched optional input sends `""`, so this is
       * reachable from the UI rather than theoretical. The validator maps it
       * to undefined too; this setter is here because the index is a
       * correctness guarantee and must not depend on every future caller -
       * a webhook handler, a script, a backfill - remembering to normalise.
       */
      set: blankToUndefined,
      /**
       * ONLY A PROCESSOR MAY FILL THIS IN, AND THE INDEX IS WHY.
       *
       * The two reference fields are not interchangeable and their index
       * rules are opposites: this one is `unique` because a processor id is
       * machine-generated and globally distinct, while `externalReference` is
       * NOT unique because two banks can issue the same cheque number. So a
       * cheque number typed in here is the blank-string bug in another
       * costume - a human-entered value landing in an index that treats a
       * collision as a duplicate charge. The second cheque that happens to
       * share a number with an earlier one is then rejected as money already
       * recorded, which it is not.
       *
       * It also quietly breaks the thing the field exists for: the id stops
       * meaning "this charge, at this processor", so a webhook replay can no
       * longer be told apart from a new payment by looking at it.
       *
       * The guard lives on the model rather than in Zod for the same reason
       * the `cheque` requirement does - the method is chosen PER PAYMENT LINE
       * (one invoice can be settled part by card and part by store credit in
       * a single `paySupplierInvoice` request), so the rule has to sit where
       * it can see the method it belongs to.
       */
      validate: {
        validator: function (this: any, id: string) {
          if (!id) return true;
          return isProcessorPaymentMethod(this.paymentMethod);
        },
        message:
          "A processor transaction id belongs to a card or Stripe payment; `{VALUE}` was recorded against a method that issues no such id. A cheque number, bank reference or transfer confirmation code goes in `externalReference`.",
      },
    },
    settlementFee: {
      type: Number,
      default: 0,
      min: 0,
      /**
       * Allowed on ANY method where cash actually moves, because any of them
       * can cost something: a card percentage, a wire charge, a cheque
       * handling fee, even a cash deposit fee at the branch. Restricting it to
       * cards and Stripe was wrong - a bank transfer fee is the commonest one
       * in practice and had nowhere to go.
       *
       * Refused on `supplier_credit` and `write_off`, and that is not a
       * technicality: no bank is involved, so there is no account for a charge
       * to come out of. A fee there would mean the row's own arithmetic had
       * invented cash.
       */
      validate: {
        validator: function (this: any, fee: number) {
          if (!fee) return true;
          return isCashPaymentMethod(this.paymentMethod);
        },
        message:
          "A settlement fee needs a payment method where money actually moves; `{VALUE}` was recorded against store credit or a write-off, where no bank account is involved.",
      },
    },
    clearingStatus: {
      type: String,
      enum: CLEARING_STATUSES,
      required: true,
      /**
       * NO SCHEMA DEFAULT ON PURPOSE. A default is applied when the document
       * is constructed, which would make "the client sent nothing" and "the
       * default was applied" indistinguishable by the time the hook runs -
       * and the hook has to be able to tell, because it must derive the value
       * on a NEW row and leave an existing one alone. Marking a cheque
       * cleared saves the document, which re-runs the hook; a hook that could
       * not tell would stamp it straight back to `pending`.
       */
    },
    clearedAt: { type: Date },
    /**
     * Derived from `amount`, `settlementFee` and the direction of
     * `transactionType`, and written by the pre("validate") hook below -
     * see IFinancialTransaction.netCashAmount for why it is stored at all
     * rather than computed on read. `required`, so a row can never reach the
     * database without it; no `min`, because an inbound fee larger than the
     * settlement really does take the account down.
     */
    netCashAmount: { type: Number, required: true },

    description: { type: String },
    notes: { type: String, trim: true }, // Was declared on the interface but missing here, so strict mode dropped it
    transactionDate: { type: Date, default: Date.now },
    recordedBy: {
      type: Schema.Types.ObjectId,
      ref: MODEL_NAMES.USERS,
      required: true,
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

/**
 * Which `transactionType`s bring money IN. A fee comes OUT of an inbound
 * settlement and is added ON TOP of an outbound one - see
 * IFinancialTransaction.netCashAmount for why that asymmetry is real and not a
 * sign convention.
 */
export const INBOUND_TRANSACTION_TYPES: readonly TransactionType[] = [
  "income",
  "refund_in",
];

/**
 * WHICH TENDERS MAY LAND IN WHICH KIND OF ACCOUNT.
 *
 * This is the pairing that makes the account meaningful rather than
 * decorative. You cannot hand physical notes to a payment provider, a cheque
 * cannot be dropped into a till, and a Stripe charge does not appear in the
 * bank until Stripe pays out - so a row claiming any of those is describing
 * something that did not happen, and it would reconcile against nothing.
 *
 * Read as "where can this tender come to rest":
 *
 *   cash           -> the till. (A deposit at the branch is a separate
 *                     movement between two accounts, not this payment.)
 *   cheque         -> a bank account. It is drawn on one and presented to one.
 *   bank_transfer  -> a bank account, by definition.
 *   card / wallet  -> either: an acquirer deposits straight to the bank,
 *                     while Stripe, Paymob or a wallet operator holds the
 *                     money in their own balance first.
 */
export const ACCOUNT_KINDS_BY_TENDER: Record<
  string,
  readonly FinancialAccountKind[]
> = {
  cash: ["cash_drawer"],
  cheque: ["bank"],
  bank_transfer: ["bank"],
  card: ["bank", "processor_balance"],
  wallet: ["bank", "processor_balance"],
};

export const accountKindFitsTender = (
  method: string,
  kind: FinancialAccountKind,
) => (ACCOUNT_KINDS_BY_TENDER[method] ?? []).includes(kind);

/**
 * THE ONE PLACE THE FORMULA LIVES. `amount` settles the document; this is what
 * the bank shows. A 1,000 service paid by card with a 29 fee settles the ticket
 * for 1,000 and deposits 971. A 1,000 supplier invoice paid by wire with a 5
 * charge settles the invoice for 1,000 and takes 1,005 out. Both numbers are
 * true in both cases, and a reconciliation needs the second.
 *
 * Exported so the hook, the backfill script and any report that recomputes it
 * cannot drift apart - three copies of a sign convention is how an outbound fee
 * ends up subtracted again somewhere.
 */
export const computeNetCashAmount = (row: {
  amount?: number;
  settlementFee?: number;
  transactionType: TransactionType;
}) => {
  const amount = row.amount || 0;
  const fee = row.settlementFee || 0;
  const inbound = INBOUND_TRANSACTION_TYPES.includes(row.transactionType);
  return Number((inbound ? amount - fee : amount + fee).toFixed(2));
};

/**
 * Stamp the net unconditionally, overwriting anything the request supplied.
 * It is a restatement of fields the row already carries, so a client value
 * could only contradict them - and because the ledger is append-only, stamping
 * it once at insert is the whole lifecycle. On `validate` rather than `save`
 * so it also covers the two `insertMany` paths in the controller, which
 * validate each document but run no save middleware.
 */
financialTransactionSchema.pre("validate", async function () {
  this.netCashAmount = computeNetCashAmount(this);

  /**
   * THE ACCOUNT IS LOADED HERE RATHER THAN PASSED IN, and it earns the read
   * twice over: it both ENFORCES the tender/kind pairing and derives
   * `clearingStatus`.
   *
   * Why the pairing is checked here as well as in the controller: a guarantee
   * must not depend on every future caller remembering it. The controller's
   * `assertAccountAcceptsTender` gives a better message and refuses before
   * any work is done, which is what an admin needs - but a script, a backfill
   * or a webhook handler inserting a row directly would sail straight past
   * it. Same reasoning as the `blankToUndefined` setter on
   * `processorTransactionId`: the model is the floor, the controller is the
   * courtesy.
   *
   * Read once, projected to the two fields that matter, session aware via
   * `this.$session()` - the same pattern the numbering hooks use, or the read
   * would fall outside the transaction it belongs to. Only when the account
   * is new or changed, so marking a cheque cleared (which re-saves the
   * document) does not pay for it again.
   */
  let source: AccountClearingSource | undefined;

  /**
   * Scoped to the tenders that actually move money. A `supplier_credit` or
   * `write_off` row carrying an account is wrong for a different reason -
   * nothing moved, so nowhere received it - and the path's own validator says
   * exactly that. Letting the pairing check reach it first would answer a
   * false claim with a message about account kinds, which is true but not the
   * point.
   */
  if (
    this.account &&
    isCashPaymentMethod(this.paymentMethod) &&
    (this.isNew || this.isModified("account"))
  ) {
    const account = await FinancialAccount.findById(this.account)
      .select("clearingSource kind isActive name")
      .session(this.$session() ?? null)
      .lean();

    if (!account) {
      this.invalidate(
        "account",
        "That financial account does not exist, so this row could never be reconciled against anything.",
        this.account,
      );
    } else {
      source = account.clearingSource;

      if (!accountKindFitsTender(this.paymentMethod, account.kind)) {
        const allowed = (
          ACCOUNT_KINDS_BY_TENDER[this.paymentMethod] ?? []
        ).join(" or ");
        this.invalidate(
          "account",
          `A ${this.paymentMethod} payment cannot rest in "${account.name}", which is a ${account.kind} account. It needs ${allowed ? `a ${allowed} account` : "a different kind of account"}.`,
          this.account,
        );
      }
    }
  }

  /**
   * Derive the clearing status on a NEW row only. `isNew` is not used as the
   * test here, because an insert whose status is already set (a backfill, a
   * future webhook handler creating an already-settled row) should keep what
   * it was given; the question is whether the field has a value. Either way
   * the clearing endpoints can move it afterwards without this hook stamping
   * their work back to the default.
   */
  if (!this.clearingStatus) {
    this.clearingStatus = deriveClearingStatus(this.paymentMethod, source);
  }
});

// Serves reopenShortClosedItem and reverseFinancialTransaction: the live
// (unreversed) rows that drew on one credit document. Without it this is a
// collection scan over the whole ledger, which only grows.
financialTransactionSchema.index({
  appliedCreditDocumentId: 1,
  reversedByTransaction: 1,
});

// Serves "what settled this document?" - the ledger view of one invoice,
// return or note.
financialTransactionSchema.index({ referenceType: 1, referenceId: 1 });

/**
 * IDEMPOTENCY. Sparse, so the overwhelming majority of rows (cash, credit,
 * write-offs) carry no processor id and never collide; unique, so a webhook
 * replay or a double-submitted card charge fails the insert instead of
 * recording the same money twice. This is the one index here that is a
 * CORRECTNESS guarantee rather than a performance one.
 */

//!  sparse: true means only index documents where the field is present, so the cash, cheque, store-credit and write-off rows — the overwhelming majority — are simply not in the index. It doesn't weaken the guarantee; it's what makes the guarantee applicable only where it's meaningful.

//! Two traps worth knowing:

//! Never write processorTransactionId: null explicitly. An explicit null is a present value, so it gets indexed, and the second such row collides
financialTransactionSchema.index(
  { processorTransactionId: 1 },
  { unique: true, sparse: true },
);

// Reconciliation lookup: "which row is this line on the bank statement?"
// NOT unique - see IFinancialTransaction.externalReference.
financialTransactionSchema.index({ externalReference: 1 }, { sparse: true });

// Serves every period figure: cash moved between two dates, the bank-charges
// total, and the per-method breakdown. `transactionDate` leads because it is
// the VALUE date and therefore the range every report is cut on; a report that
// cut on `createdAt` instead would put a cheque in the month it was typed.
// This is half of what storing `netCashAmount` bought - the sums become a
// plain `$group` over an indexed range instead of a scan with a `$cond`.
financialTransactionSchema.index({ transactionDate: 1, paymentMethod: 1 });

// Serves the outstanding-cheques report ("what have we written that the bank
// has not taken yet?") and the cleared-cash figure. `clearingStatus` leads
// because it is the selective half - `pending` is a handful of rows out of the
// whole ledger - and `transactionDate` follows so the report comes out in
// order, and ages ("outstanding 40 days") can be ranged on, without a sort.
financialTransactionSchema.index({ clearingStatus: 1, transactionDate: 1 });

export const FinancialTransaction = mongoose.model<IFinancialTransaction>(
  MODEL_NAMES.FINANCIAL_TRANSACTION,
  financialTransactionSchema,
);
