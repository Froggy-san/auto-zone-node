/**
 * SUPPLIER BALANCE SERVICE
 * ========================
 * The ONLY module allowed to write `Supplier.totalUnpaidInvoices` and
 * `Supplier.availableStoreCredit`. Every controller that changes an invoice,
 * a supplier return, a debit/credit note or a payment calls in here instead of
 * touching the supplier document itself.
 *
 * THE BUSINESS RULES (single source of truth)
 * -------------------------------------------
 * totalUnpaidInvoices  = what WE owe the supplier, gross of store credit
 *     Σ (grandTotal − amountPaid)       over APPROVED invoices (per invoice, never < 0)
 *   + Σ (totalAmount − amountSettled)   over open/partially settled DEBIT notes
 *
 * availableStoreCredit = what the SUPPLIER owes us, spendable on any of their invoices
 *     Σ (grandTotalRefund − creditApplied) over COMPLETED `supplier_credit` returns
 *   + Σ (totalAmount − amountSettled)      over open/partially settled CREDIT notes
 *
 * The `*Contribution()` helpers below express those rules per document. The
 * aggregation in `computeSupplierBalances()` expresses the same rules over a
 * whole collection. If you change a rule, change it in BOTH places.
 *
 * TWO WAYS TO KEEP THE CACHE UP TO DATE
 * -------------------------------------
 * - accumulate: each call site passes a DELTA (after − before contribution of
 *               the document it changed) and we `$inc` it. Cheapest; only
 *               correct if every call site computes its delta correctly.
 * - derive:     ignore the delta and recompute both balances from the source
 *               documents, then `$set` them. One indexed aggregation per write;
 *               correct by construction and self-healing.
 * - shadow:     (default) accumulate, then ALSO derive and log any mismatch.
 *               Use this while deciding between the two: a clean log over
 *               real usage means the delta code is right. It is deliberately
 *               the most expensive mode (it does both), and a verification
 *               mode rather than a permanent one.
 *
 * Choose with the env var SUPPLIER_BALANCE_STRATEGY=accumulate|derive|shadow.
 * Call sites never change when you switch: they always pass a delta, and
 * `derive` simply ignores it.
 *
 * Reads are identical in every mode (the supplier document carries the two
 * numbers). The strategies only differ in the cost of a WRITE.
 *
 * CALLING CONTRACT
 * ----------------
 * 1. Call inside the same transaction (`session`) as the document change.
 * 2. Call AFTER the source document is saved (derive/shadow read it back).
 * 3. Compute `before` from the document BEFORE you mutate it:
 *      const before = invoiceUnpaidContribution(invoice);
 *      ...mutate + save...
 *      await syncSupplierBalances(invoice.supplierId,
 *        { unpaidInvoices: invoiceUnpaidContribution(invoice) - before }, session);
 */
import { ClientSession, Types } from "mongoose";
import { Supplier } from "../models/supplier.model";
import { SupplierInvoice } from "../models/supplierInvoice.model";
import {
  ISupplierReturn,
  SupplierReturn,
} from "../models/supplierReturn.model";
import {
  DebitCreditNote,
  IDebitCreditNote,
} from "../models/debitCreditNote.model";
import { MODEL_NAMES } from "../@types/modelNames";
import { CreditDocumentType } from "../models/financialTransaction.model";
import { AppError } from "../utils/appError";
import { formatNumberToFixed } from "../utils/helper";

type ObjectIdLike = Types.ObjectId | string;

export interface SupplierBalances {
  totalUnpaidInvoices: number;
  availableStoreCredit: number;
  pendingSupplierRefunds: number;
}

/** A change to apply to the cached balances. Omitted fields mean "no change". */
export interface SupplierBalanceDelta {
  unpaidInvoices?: number;
  storeCredit?: number;
  pendingRefunds?: number;
}

// ============================================================================
// STRATEGY
// ============================================================================

export const SUPPLIER_BALANCE_STRATEGIES = [
  "accumulate",
  "derive",
  "shadow",
] as const;
export type SupplierBalanceStrategy =
  (typeof SUPPLIER_BALANCE_STRATEGIES)[number];

/** Read at call time so the env var can be flipped without code changes. */
export const getSupplierBalanceStrategy = (): SupplierBalanceStrategy => {
  const raw = process.env.SUPPLIER_BALANCE_STRATEGY as SupplierBalanceStrategy;
  return SUPPLIER_BALANCE_STRATEGIES.includes(raw) ? raw : "shadow";
};

// Anything below a cent is float noise, not a real balance change.
const EPSILON = 0.01;
const round2 = (n: number) => formatNumberToFixed(n || 0, 2);
const toObjectId = (id: ObjectIdLike) =>
  typeof id === "string" ? new Types.ObjectId(id) : id;

// ============================================================================
// PER-DOCUMENT CONTRIBUTIONS (the rules, one document at a time)
// ============================================================================

/** How much a single invoice adds to `totalUnpaidInvoices`. */
export const invoiceUnpaidContribution = (invoice: {
  status: string;
  grandTotal: number;
  amountPaid?: number;
}): number => {
  // Only approved invoices are real liabilities. Drafts/submitted are just
  // paperwork; canceled ones are void.
  if (invoice.status !== "approved") return 0;
  // Overpayment is not a negative liability, so clamp per invoice.
  return round2(
    Math.max(0, (invoice.grandTotal || 0) - (invoice.amountPaid || 0)),
  );
};

/** How much a single supplier return adds to `availableStoreCredit`. */
export const returnStoreCreditContribution = (ret: {
  refundMethod: string;
  returnStatus: string;
  grandTotalRefund: number;
  creditApplied?: number;
}): number => {
  // Credit exists only once the supplier has ACCEPTED the return (completed),
  // and only for returns settled as store credit. Cash-like returns are
  // settled by receiving money, not by credit.
  if (ret.refundMethod !== "supplier_credit") return 0;
  if (ret.returnStatus !== "completed") return 0;
  return round2(
    Math.max(0, (ret.grandTotalRefund || 0) - (ret.creditApplied || 0)),
  );
};

/**
 * How much a single note adds to each balance.
 *
 * A credit note whose `refundMethod` is cash-like is NOT store credit: the
 * supplier is paying that value back rather than letting it be spent, so
 * counting it would claim spendable credit that does not exist. It leaves the
 * balances entirely and is closed by `receiveCreditNoteRefund`.
 */
export const noteContribution = (note: {
  type: string;
  status: string;
  totalAmount: number;
  amountSettled?: number;
  refundMethod?: string;
}): Required<SupplierBalanceDelta> => {
  const isOpen = note.status === "open" || note.status === "partially_settled";
  const remaining = isOpen
    ? round2(Math.max(0, (note.totalAmount || 0) - (note.amountSettled || 0)))
    : 0;

  if (note.type === "debit") {
    // Money the garage owes. refundMethod is cleared on debit notes by the
    // model hook, and is not consulted here either way.
    return { unpaidInvoices: remaining, storeCredit: 0, pendingRefunds: 0 };
  }

  // A credit note the supplier is paying back in CASH is not spendable credit:
  // counting it would claim credit that cannot be spent. It goes to
  // pendingRefunds instead, and is closed by receiveCreditNoteRefund.
  //
  // Reaching here means the note is a credit note (debit returned above). The
  // `|| "supplier_credit"` fallback is only for values that skip Mongoose
  // defaults: documents written before the field existed, and raw results from
  // .lean()/.aggregate(). A hydrated document always has it set.
  const isSpendable =
    (note.refundMethod || "supplier_credit") === "supplier_credit";
  //! Clarification:  If the refundMethod on a credit note isn't set to "supplier_credit" then it has to be a cash refundeMethod such as (cash, bank_note, etc), that is why we are doing the isSpendable check, if it is spendable that means there is credit score that can be spent, but if it isn't that mean it's cash hints why we are marking the remaining here as pendingRefund meaning that the supplier will pay the credit score with cash instead.
  return {
    unpaidInvoices: 0,
    storeCredit: isSpendable ? remaining : 0,
    pendingRefunds: isSpendable ? 0 : remaining,
  };
};

/**
 * Cash a single supplier return is still waiting on.
 *
 * Mirrors `returnStoreCreditContribution`: only a COMPLETED return counts (the
 * supplier has accepted it), and only a cash-like one, since a store-credit
 * return is tracked by `creditApplied` rather than by money arriving.
 */
export const returnPendingRefundContribution = (ret: {
  refundMethod: string;
  returnStatus: string;
  grandTotalRefund: number;
  refundAmountReceived?: number;
}): number => {
  if (ret.refundMethod === "supplier_credit") return 0;
  if (ret.returnStatus !== "completed") return 0;
  return round2(
    Math.max(0, (ret.grandTotalRefund || 0) - (ret.refundAmountReceived || 0)),
  );
};

// ============================================================================
// DERIVE (the same rules, over whole collections)
// ============================================================================

/** `Σ max(0, minuend − subtrahend)`, treating a missing subtrahend as 0. */
const sumPositiveDifference = (minuend: string, subtrahend: string) => ({
  $sum: {
    $max: [0, { $subtract: [minuend, { $ifNull: [subtrahend, 0] }] }],
  },
});

/**
 * Recomputes both balances from the source documents WITHOUT writing them.
 * Mirrors the `*Contribution()` helpers above.
 *
 * COST: each $match is deliberately narrowed to documents that can still
 * contribute anything, and every collection has a matching index (see the
 * bottom of each model file). A settled document contributes exactly 0, so
 * excluding it cannot change the sum — it only keeps the scan small. A
 * supplier with 1,000 invoices of which 6 are unpaid scans 6 index entries,
 * not 1,000 documents; the sums are covered by the indexes, so the invoices
 * themselves are never loaded.
 */
export const computeSupplierBalances = async (
  supplierId: ObjectIdLike,
  session?: ClientSession,
): Promise<SupplierBalances> => {
  // aggregate() does not cast like find() does, so the id must be an ObjectId.
  const id = toObjectId(supplierId);
  const s = session ?? null;

  const [invoiceAgg, returnAgg, noteAgg, pendingReturnAgg, pendingNoteAgg] =
    await Promise.all([
      SupplierInvoice.aggregate<{ total: number }>([
        {
          $match: {
            supplierId: id,
            status: "approved",
            // "paid"/"overpaid" mean amountPaid >= grandTotal, which
            // determinePaymentStatus is the only writer of, so those invoices
            // owe nothing and are skipped.
            paymentStatus: { $nin: ["paid", "overpaid"] },
          },
        },
        {
          $group: {
            _id: null,
            total: sumPositiveDifference("$grandTotal", "$amountPaid"),
          },
        },
      ]).session(s),

      SupplierReturn.aggregate<{ total: number }>([
        {
          $match: {
            supplier: id,
            refundMethod: "supplier_credit",
            returnStatus: "completed",
            // Same idea: a fully applied return has no credit left.
            creditStatus: { $in: ["unapplied", "partially_applied"] },
          },
        },
        {
          $group: {
            _id: null,
            total: sumPositiveDifference("$grandTotalRefund", "$creditApplied"),
          },
        },
      ]).session(s),

      DebitCreditNote.aggregate<{ _id: "debit" | "credit"; total: number }>([
        {
          $match: {
            supplier: id,
            status: { $in: ["open", "partially_settled"] },
            // Mirrors noteContribution: a credit note the supplier is paying
            // back in cash is not spendable credit, so it is excluded. Debit
            // notes have no refundMethod, hence the null branch.
            $or: [
              { type: "debit" },
              { refundMethod: "supplier_credit" },
              { refundMethod: { $exists: false } },
              { refundMethod: null },
            ],
          },
        },
        {
          $group: {
            _id: "$type",
            total: sumPositiveDifference("$totalAmount", "$amountSettled"),
          },
        },
      ]).session(s),

      // Cash still owed to us: completed cash-like returns, plus credit notes
      // the supplier is paying back rather than letting us spend.
      SupplierReturn.aggregate<{ total: number }>([
        {
          $match: {
            supplier: id,
            refundMethod: { $ne: "supplier_credit" },
            returnStatus: "completed",
          },
        },
        {
          $group: {
            _id: null,
            total: sumPositiveDifference(
              "$grandTotalRefund",
              "$refundAmountReceived",
            ),
          },
        },
      ]).session(s),

      DebitCreditNote.aggregate<{ total: number }>([
        {
          $match: {
            supplier: id,
            type: "credit",
            status: { $in: ["open", "partially_settled"] },
            refundMethod: { $nin: ["supplier_credit", null] },
          },
        },
        {
          $group: {
            _id: null,
            total: sumPositiveDifference("$totalAmount", "$amountSettled"),
          },
        },
      ]).session(s),
    ]);

  const openDebitNotes = noteAgg.find((n) => n._id === "debit")?.total ?? 0;
  const openCreditNotes = noteAgg.find((n) => n._id === "credit")?.total ?? 0;

  return {
    totalUnpaidInvoices: round2((invoiceAgg[0]?.total ?? 0) + openDebitNotes),
    availableStoreCredit: round2((returnAgg[0]?.total ?? 0) + openCreditNotes),
    pendingSupplierRefunds: round2(
      (pendingReturnAgg[0]?.total ?? 0) + (pendingNoteAgg[0]?.total ?? 0),
    ),
  };
};

/** The balances as currently CACHED on the supplier document. */
export const readCachedSupplierBalances = async (
  supplierId: ObjectIdLike,
  session?: ClientSession,
): Promise<SupplierBalances | null> => {
  const supplier = await Supplier.findById(supplierId)
    .select("totalUnpaidInvoices availableStoreCredit pendingSupplierRefunds")
    .session(session ?? null);
  if (!supplier) return null;
  return {
    totalUnpaidInvoices: round2(supplier.totalUnpaidInvoices),
    availableStoreCredit: round2(supplier.availableStoreCredit),
    pendingSupplierRefunds: round2(supplier.pendingSupplierRefunds),
  };
};

/**
 * Derive + persist, without reading the old values first. This is what
 * `derive` mode runs on every write; `recalcSupplierBalances` wraps it when
 * the caller also wants a before/after report.
 */
const deriveAndStoreSupplierBalances = async (
  supplierId: ObjectIdLike,
  session?: ClientSession,
): Promise<SupplierBalances> => {
  const derived = await computeSupplierBalances(supplierId, session);

  const result = await Supplier.updateOne(
    { _id: supplierId },
    { $set: derived },
    { session },
  );
  if (result.matchedCount === 0) {
    throw new AppError(
      `Supplier ${supplierId} not found while updating balances`,
      404,
    );
  }
  return derived;
};

/** Derive + persist, reporting the cached balances before and after. */
export const recalcSupplierBalances = async (
  supplierId: ObjectIdLike,
  session?: ClientSession,
): Promise<{ before: SupplierBalances; after: SupplierBalances }> => {
  const before = await readCachedSupplierBalances(supplierId, session);
  if (!before) throw new AppError("Supplier not found", 404);

  const after = await deriveAndStoreSupplierBalances(supplierId, session);
  return { before, after };
};

// ============================================================================
// ACCUMULATE
// ============================================================================

/**
 * Applies a delta with `$inc`. Deliberately does NOT clamp at 0: a negative
 * balance means a delta was wrong somewhere, and hiding it (the old
 * `if (x < 0) x = 0`) only makes drift invisible. Shadow mode and the
 * reconcile endpoint surface and fix it instead.
 */
export const applySupplierBalanceDelta = async (
  supplierId: ObjectIdLike,
  delta: SupplierBalanceDelta,
  session?: ClientSession,
): Promise<void> => {
  const inc: Record<string, number> = {};
  const unpaid = round2(delta.unpaidInvoices ?? 0);
  const credit = round2(delta.storeCredit ?? 0);
  const pending = round2(delta.pendingRefunds ?? 0);
  if (Math.abs(unpaid) >= EPSILON) inc.totalUnpaidInvoices = unpaid;
  if (Math.abs(credit) >= EPSILON) inc.availableStoreCredit = credit;
  if (Math.abs(pending) >= EPSILON) inc.pendingSupplierRefunds = pending;
  if (Object.keys(inc).length === 0) return;

  const result = await Supplier.updateOne(
    { _id: supplierId },
    { $inc: inc },
    { session },
  );
  if (result.matchedCount === 0) {
    throw new AppError(
      `Supplier ${supplierId} not found while updating balances`,
      404,
    );
  }
};

/**
 * Shadow-mode check: compares the just-updated cached balances against a
 * fresh derivation and logs any mismatch. Never throws, and never writes:
 * the point is to gather evidence that the deltas are right, not to block
 * the garage from working or to quietly paper over a bad delta.
 */
const reportBalanceDrift = async (
  supplierId: ObjectIdLike,
  session?: ClientSession,
): Promise<void> => {
  const cached = await readCachedSupplierBalances(supplierId, session);
  if (!cached) return;

  const derived = await computeSupplierBalances(supplierId, session);
  const unpaidDrift = round2(
    cached.totalUnpaidInvoices - derived.totalUnpaidInvoices,
  );
  const creditDrift = round2(
    cached.availableStoreCredit - derived.availableStoreCredit,
  );

  if (Math.abs(unpaidDrift) >= EPSILON || Math.abs(creditDrift) >= EPSILON) {
    console.warn(
      `[supplier-balance drift] supplier=${supplierId} ` +
        `cached=${JSON.stringify(cached)} ` +
        `derived=${JSON.stringify(derived)} ` +
        `drift=${JSON.stringify({ unpaidDrift, creditDrift })}. ` +
        `Drift from before this service existed is expected until ` +
        `POST /suppliers/reconcile has been run once.`,
    );
  }
};

// ============================================================================
// THE ENTRY POINT CONTROLLERS USE
// ============================================================================

/**
 * Bring the supplier's cached balances in line with a document change.
 * See the CALLING CONTRACT at the top of this file.
 */
export const syncSupplierBalances = async (
  supplierId: ObjectIdLike,
  delta: SupplierBalanceDelta,
  session?: ClientSession,
): Promise<void> => {
  switch (getSupplierBalanceStrategy()) {
    case "accumulate":
      await applySupplierBalanceDelta(supplierId, delta, session);
      return;
    case "derive":
      // The delta is ignored on purpose: the recompute is the answer.
      await deriveAndStoreSupplierBalances(supplierId, session);
      return;
    case "shadow":
      await applySupplierBalanceDelta(supplierId, delta, session);
      await reportBalanceDrift(supplierId, session);
      return;
  }
};

// ============================================================================
// SPENDING STORE CREDIT
// ============================================================================

export interface StoreCreditAllocation {
  documentType: CreditDocumentType;
  documentId: Types.ObjectId;
  documentNumber: string;
  amount: number;
}

/**
 * Draws `amount` of store credit from the supplier's credit documents,
 * OLDEST FIRST (FIFO), across both completed `supplier_credit` returns and
 * open credit notes. Each drawn document gets its `creditApplied` /
 * `amountSettled` bumped and is saved, which also refreshes its status via
 * its pre("validate") hook.
 *
 * Returns one allocation per document touched. The caller then:
 *   1. writes one FinancialTransaction per allocation, so
 *      `appliedCreditDocumentId` always names exactly one document;
 *   2. calls `syncSupplierBalances(..., { storeCredit: -amount })`.
 *
 * Availability is checked against the DOCUMENTS, not the cached supplier
 * field, so a drifted cache can never block a legitimate spend or allow an
 * overspend. Concurrency: two payments drawing from the same document both
 * write that document inside their transactions, so MongoDB raises a write
 * conflict and `runTransactionWithRetry` replays the loser against fresh data.
 */
export const allocateSupplierStoreCredit = async (
  supplierId: ObjectIdLike,
  amount: number,
  session: ClientSession,
): Promise<StoreCreditAllocation[]> => {
  const target = round2(amount);
  if (target <= 0) return [];

  const [returns, notes] = await Promise.all([
    SupplierReturn.find({
      supplier: supplierId,
      refundMethod: "supplier_credit",
      returnStatus: "completed",
      creditStatus: { $in: ["unapplied", "partially_applied"] },
    }).session(session),
    DebitCreditNote.find({
      supplier: supplierId,
      type: "credit",
      status: { $in: ["open", "partially_settled"] },
      // Only spendable credit. A note awaiting a cash refund is settled by
      // receiveCreditNoteRefund, not by being drawn down on an invoice.
      // ($in with null also matches notes saved before the field existed.)
      refundMethod: { $in: ["supplier_credit", null] },
    }).session(session),
  ]);

  // One queue across both document types, ordered by when each credit
  // became available.
  type Source =
    | { kind: "return"; doc: ISupplierReturn; grantedAt: number }
    | { kind: "note"; doc: IDebitCreditNote; grantedAt: number };

  const queue: Source[] = [
    ...returns.map((doc) => ({
      kind: "return" as const,
      doc,
      grantedAt: (doc.completedAt ?? doc.createdAt).getTime(),
    })),
    ...notes.map((doc) => ({
      kind: "note" as const,
      doc,
      grantedAt: doc.createdAt.getTime(),
    })),
  ].sort((a, b) => a.grantedAt - b.grantedAt);

  const remainingOf = (source: Source) =>
    source.kind === "return"
      ? returnStoreCreditContribution(source.doc)
      : noteContribution(source.doc).storeCredit;

  const available = round2(queue.reduce((sum, s) => sum + remainingOf(s), 0));
  if (available + EPSILON < target) {
    throw new AppError(
      `Insufficient supplier credit. Trying to use ${target}, but only ${available} is available.`,
      400,
    );
  }

  const allocations: StoreCreditAllocation[] = [];
  let left = target;

  //! We are updating the sattlement of those documents using the pre validate hook in their models, that is why we aren't updating them inside the loop right now.
  for (const source of queue) {
    if (left < EPSILON) break;
    const draw = round2(Math.min(left, remainingOf(source)));
    if (draw < EPSILON) continue;

    if (source.kind === "return") {
      source.doc.creditApplied = round2((source.doc.creditApplied || 0) + draw);
      await source.doc.save({ session });
      allocations.push({
        documentType: MODEL_NAMES.SUPPLIER_RETURN,
        documentId: source.doc._id as Types.ObjectId,
        documentNumber: source.doc.returnNumber,
        amount: draw,
      });
    } else {
      source.doc.amountSettled = round2((source.doc.amountSettled || 0) + draw);
      await source.doc.save({ session });
      allocations.push({
        documentType: MODEL_NAMES.DEBIT_CREDIT_NOTE,
        documentId: source.doc._id as Types.ObjectId,
        documentNumber: source.doc.noteNumber,
        amount: draw,
      });
    }

    left = round2(left - draw);
  }

  return allocations;
};
