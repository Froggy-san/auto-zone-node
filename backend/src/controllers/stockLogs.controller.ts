import mongoose from "mongoose";
import StockLogs, { IStockLog } from "../models/stockLogsModel";

interface IsStockTouchedProps {
  productId: string;
  // referenceId: string;
  // referenceType: ReferenceType;
  date: Date;
  session?: mongoose.mongo.ClientSession;
}

/**
 * HAS ANYTHING LEFT THE SHELF SINCE `date`?
 *
 * The gate on every retroactive edit of a receipt. The question it has to
 * answer is not "was there a sale?" but the narrower one that actually
 * matters for costing: did units leave the pool at an average that included
 * the cost now being changed? If so the value that left is already posted -
 * into COGS on a sale, into a shrinkage figure on a write-off, onto a return
 * line as `inventoryValueAtShipment` - and no WAC patch can reach back and
 * correct it. The edit must be refused and the correction raised as a
 * `DebitCreditNote` instead, which can split the variance into
 * `inventoryVariance` / `cogsVariance`.
 *
 * WHY THERE IS NO LONGER A LIST OF REASONS. This used to filter on a
 * hand-maintained `consumingReasons` whitelist alongside `change < 0`, and
 * the whitelist had drifted badly:
 *
 *   - it listed `"adjustment"`, which NOTHING writes, while the value stock
 *     adjustments actually write - `"stock-adjustment"` - was absent. So
 *     writing off 40 units on Tuesday did not count as the stock having been
 *     touched, and a cost edit on Wednesday sailed through, silently
 *     invalidating the value the write-off was booked at.
 *   - `"supplier-return"` was absent too, so shipping goods back to a
 *     supplier - units leaving at WAC, with that value frozen on the return
 *     line - also failed to block an edit.
 *   - `"invoice-canceled"` was absent, being newer than the list.
 *
 * Every one of those is the same mistake: a whitelist has to be extended by
 * hand each time a stock-mutating flow is added, and three separate flows
 * forgot. `change < 0` cannot drift - it is the condition itself, not a
 * proxy for it - so a flow added tomorrow is covered the day it lands.
 *
 * The one thing the whitelist bought was excluding negative rows that are
 * reversals of a receipt rather than consumption (`manual-correction`,
 * `supplier-delete`, `invoice-canceled`). It did not actually exclude them -
 * two of the three were on the list - and it should not: those units came off
 * the shelf at the then-current average too, and their recorded
 * `totalValueChange` is just as unreachable. Refusing is the safe direction
 * anyway; the admin always has the note route.
 *
 * `cost-adjustment` rows carry `change === 0` and so never match, which is
 * right: a revaluation moved no units.
 */
export async function isStockTouched({
  productId,
  date,
  session,
}: IsStockTouchedProps): Promise<IStockLog | null> {
  const currentSession = session ?? null;
  const stockLog = await StockLogs.findOne({
    product: productId, // Only care about the product
    createdAt: { $gt: date }, // After the invoice date
    change: { $lt: 0 }, // That consumed stock
    isDeleted: false,
  }).session(currentSession);

  return stockLog;
}
