import mongoose from "mongoose";
import { SupplierReturn } from "../models/supplierReturn.model";
import { StockAdjustment } from "../models/stockAdjustment.model";

/**
 * ON-HAND STOCK IS NOT AVAILABLE STOCK.
 * -------------------------------------------------------------------------
 * `Product.stock` is what is physically on the shelf. Some of it is already
 * promised to documents that have not moved it yet:
 *
 *   - a DRAFT `SupplierReturn` - units picked to go back to a supplier, not
 *     yet shipped, so still counted in `Product.stock`.
 *   - an OPEN `StockAdjustment` (draft or pending_approval) with a negative
 *     line - units reported missing, not yet written off. Draft counts too:
 *     a count sheet saved for later has picked out the same units as one sent
 *     for approval, and leaving drafts out would have re-opened the very
 *     blind spot this file exists to close the moment `draft` became
 *     reachable through the API.
 *
 * Both are claims on the same shelf, and neither used to be able to see the
 * other: 10 units could be committed to a draft return AND a pending
 * adjustment at once, and whichever was confirmed second failed at commit
 * time with "would result in negative stock" - in front of whoever happened
 * to approve it, not whoever created the conflict.
 *
 * A hold is ADVISORY. It makes the conflict visible at the moment a document
 * is created, which is where it can still be fixed. The guarantee is still
 * the guarded `$inc` inside the transaction that finally moves the stock.
 *
 * Quantities returned here are always POSITIVE magnitudes of units held.
 */

export type StockHolds = Map<string, number>;

type HoldOptions = {
  /** A document to leave out - itself, when it is being edited. */
  excludeReturnId?: mongoose.Types.ObjectId | string;
  excludeAdjustmentId?: mongoose.Types.ObjectId | string;
};

const add = (holds: StockHolds, productId: string, qty: number) => {
  if (qty <= 0) return;
  holds.set(productId, (holds.get(productId) || 0) + qty);
};

/**
 * Units held by DRAFT supplier returns. Only drafts: a shipped or completed
 * return has already left the shelf and `Product.stock` reflects it, so
 * counting it again would deduct the same goods twice.
 */
export async function getDraftReturnHolds(
  productIds: string[],
  session?: mongoose.mongo.ClientSession,
  excludeReturnId?: mongoose.Types.ObjectId | string,
): Promise<StockHolds> {
  const holds: StockHolds = new Map();
  if (!productIds.length) return holds;

  const filter: Record<string, any> = {
    returnStatus: "draft",
    "items.product": { $in: productIds },
  };
  if (excludeReturnId) filter._id = { $ne: excludeReturnId };

  const drafts = await SupplierReturn.find(filter)
    .select("items.product items.quantity")
    .lean()
    .session(session ?? null);

  const wanted = new Set(productIds.map(String));

  // A matched document brings ALL of its lines, including ones for products
  // we did not ask about, so each line is filtered again here.
  drafts.forEach((ret: any) => {
    (ret.items || []).forEach((item: any) => {
      const key = String(item.product);
      if (wanted.has(key)) add(holds, key, Number(item.quantity) || 0);
    });
  });

  return holds;
}

/**
 * Units held by adjustments that have not been settled either way. Only the
 * NEGATIVE lines: an increase promises nothing and takes nothing off the
 * shelf. `completed` is excluded because it has already moved the stock, and
 * `canceled` because it never will.
 */
export async function getOpenAdjustmentHolds(
  productIds: string[],
  session?: mongoose.mongo.ClientSession,
  excludeAdjustmentId?: mongoose.Types.ObjectId | string,
): Promise<StockHolds> {
  const holds: StockHolds = new Map();
  if (!productIds.length) return holds;

  const filter: Record<string, any> = {
    status: { $in: ["draft", "pending_approval"] },
    "items.product": { $in: productIds },
  };
  if (excludeAdjustmentId) filter._id = { $ne: excludeAdjustmentId };

  const pending = await StockAdjustment.find(filter)
    .select("items.product items.quantity")
    .lean()
    .session(session ?? null);

  const wanted = new Set(productIds.map(String));

  pending.forEach((adj: any) => {
    (adj.items || []).forEach((item: any) => {
      const key = String(item.product);
      const qty = Number(item.quantity) || 0;
      // Negative quantity = units reported missing = a claim on the shelf.
      if (qty < 0 && wanted.has(key)) add(holds, key, Math.abs(qty));
    });
  });

  return holds;
}

/** Both kinds of claim, merged. One hold map, two queries. */
export async function getStockHolds(
  productIds: string[],
  session?: mongoose.mongo.ClientSession,
  options: HoldOptions = {},
): Promise<StockHolds> {
  const [returnHolds, adjustmentHolds] = await Promise.all([
    getDraftReturnHolds(productIds, session, options.excludeReturnId),
    getOpenAdjustmentHolds(productIds, session, options.excludeAdjustmentId),
  ]);

  const merged: StockHolds = new Map(returnHolds);
  adjustmentHolds.forEach((qty, productId) => add(merged, productId, qty));
  return merged;
}

/** Merge extra holds into an existing map, in place. */
export function mergeHolds(into: StockHolds, from: StockHolds) {
  from.forEach((qty, productId) => add(into, productId, qty));
  return into;
}
