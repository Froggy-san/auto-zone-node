/**
 * INVOICE SHIPPING (FREIGHT) ALLOCATION
 * =====================================
 * Pure functions, no database access. The single place that decides how a
 * supplier invoice's `shippingAndFees` is spread across its line items.
 *
 * THE RULE
 * --------
 * Freight already absorbed by RECEIVED goods is frozen and never re-allocated.
 * Only UNABSORBED freight is spread, and only over units that have not arrived
 * yet. If no unreceived units remain, the leftover becomes
 * `invoice.unallocatedShipping` instead of inflating whatever is still on the
 * shelf.
 *
 * WHY
 * ---
 * Freight used to be re-spread as `shippingAndFees / Σ orderedQuantity` on
 * every edit. Deleting a line, or changing an ordered quantity, therefore moved
 * cost onto units that had already been received — and often already sold.
 *
 *   Freight 100; line A = 10 pads @ 50; line B = 10 filters @ 20.
 *   Rate 5/unit, so A lands at 55. Receive all, sell 6 pads (COGS 330).
 *   Delete line B -> old code pushed A to 67.50/unit: the 6 sold units' share
 *   of the extra freight (30) had nowhere to go, so it piled onto the 4
 *   survivors. Total cost was conserved, but profit was overstated by 30 and
 *   30 of phantom value sat in inventory.
 *
 * With freezing, A stays at 55 (that was its true landed cost the day it
 * arrived) and B's freight leaves with B.
 *
 * TWO THINGS THAT ARE NOT RE-ALLOCATION
 * -------------------------------------
 * 1. Changing `shippingAndFees` itself is a correction of the supplier's BILL.
 *    Received lines may be re-stamped at the corrected rate (and their WAC
 *    adjusted) as long as their stock is untouched — see
 *    `uniformFreightRate()`. That is fixing a number, not re-spreading it.
 * 2. `grandTotal` never depends on allocation. It is always
 *    `subTotal − totalDiscount + totalTax + shippingAndFees`, because the full
 *    freight is owed regardless of where the cost lands internally.
 */
import { formatNumberToFixed } from "../utils/helper";

/** The shape this module needs from an invoice line. */
export interface FreightLine {
  orderedQuantity: number;
  receivedQuantity: number;
  costPriceBeforeTax: number;
  discountPercentage?: number;
  taxRatePercentage?: number;
  shippingAbsorbed?: number;
  isReturned?: boolean;
  /** Short-closed: the rest of this line will never arrive. See the model. */
  isShortClosed?: boolean;
}

/** The shape this module needs from an invoice. */
export interface FreightInvoice {
  shippingAndFees?: number;
  items: FreightLine[];
}

const EPSILON = 0.01;
const round2 = (n: number) => formatNumberToFixed(n || 0, 2);

/** Per-unit cost excluding freight: cost − discount + tax. */
export const baseUnitCost = (line: FreightLine): number => {
  const cost = line.costPriceBeforeTax || 0;
  const discount = (cost * (line.discountPercentage || 0)) / 100;
  const tax = ((cost - discount) * (line.taxRatePercentage || 0)) / 100;
  return cost - discount + tax;
};

/**
 * Lines that still hold a share of the freight pool.
 *
 * CAUTION: nothing in the codebase sets `IInvoiceItem.isReturned`, so today
 * this is an identity filter. That is deliberate, and it must NOT be wired up
 * to supplier returns. Goods coming back do not refund the freight that
 * brought them in: it was genuinely spent, and the units genuinely arrived and
 * absorbed it. Dropping such a line here would re-spread its freight over the
 * other lines at the next bill correction, moving their WAC because something
 * happened to a different product.
 *
 * "Nothing more is coming" is `isShortClosed`, which `openQuantity` handles,
 * and a return's own cost consequences are decomposed on the SupplierReturn
 * (see `unrecoveredInboundFreight`).
 */
const activeLines = (items: FreightLine[]) =>
  items.filter((i) => !i.isReturned);

/**
 * Units still expected to arrive on this invoice.
 *
 * Short-closed lines contribute 0: nothing more is coming, so their
 * undelivered units must not keep holding a share of the freight pool. That is
 * what turns the leftover freight into `unallocatedFreight`.
 */
export const openQuantity = (items: FreightLine[]): number =>
  activeLines(items).reduce(
    (sum, i) =>
      sum +
      (i.isShortClosed
        ? 0
        : Math.max(0, (i.orderedQuantity || 0) - (i.receivedQuantity || 0))),
    0,
  );

/** Freight already frozen into received goods. */
export const absorbedFreight = (items: FreightLine[]): number =>
  round2(items.reduce((sum, i) => sum + (i.shippingAbsorbed || 0), 0));

/**
 * Freight still waiting to be attached to goods: the total bill minus what
 * received units have already frozen.
 *
 * Note what this does NOT subtract: anything previously reported as
 * unallocated. Unallocated freight is DERIVED (see `unallocatedFreight`), never
 * committed, so freight is never stranded. If an invoice is reopened — a line
 * is added, or an ordered quantity is raised — the freight that momentarily had
 * nowhere to go is automatically available to those new units again.
 */
export const unabsorbedFreight = (invoice: FreightInvoice): number =>
  round2((invoice.shippingAndFees || 0) - absorbedFreight(invoice.items));

/**
 * The rate the NEXT received unit absorbs: unabsorbed freight spread over the
 * units still expected. Returns 0 when nothing is open (there is nothing to
 * attach freight to — the remainder becomes unallocated instead).
 */
export const currentFreightRate = (invoice: FreightInvoice): number => {
  const open = openQuantity(invoice.items);
  if (open <= 0) return 0;
  return unabsorbedFreight(invoice) / open;
};

/**
 * The rate used when the freight TOTAL is corrected: a plain spread over all
 * active ordered quantity, as if allocating from scratch. Only legitimate for
 * bill corrections, never for denominator changes.
 */
export const uniformFreightRate = (invoice: FreightInvoice): number => {
  const ordered = activeLines(invoice.items).reduce(
    (sum, i) => sum + (i.orderedQuantity || 0),
    0,
  );
  if (ordered <= 0) return 0;
  return (invoice.shippingAndFees || 0) / ordered;
};

/** Freight that `newlyReceivedQty` units absorb at `rate`. */
export const freightToAbsorb = (
  newlyReceivedQty: number,
  rate: number,
): number => (newlyReceivedQty <= 0 ? 0 : round2(newlyReceivedQty * rate));

/**
 * What the supplier billed for this line: base cost (cost - discount + tax)
 * on everything ordered.
 *
 * Freight is deliberately EXCLUDED. The supplier bills line amounts plus one
 * freight line; spreading that freight into line totals is an internal costing
 * decision, not a billing fact. Keeping it out makes this number STABLE: it
 * moves only when this line changes its own cost or quantity, never because
 * another line on the invoice was received, added or deleted.
 *
 * For what the goods actually cost to land on the shelf, use
 * `shippingAbsorbed`, `receivedLineValue()` or `receivedUnitLandedCost()`.
 */
export const lineNetTotal = (line: FreightLine): number =>
  round2(baseUnitCost(line) * (line.orderedQuantity || 0));

/**
 * Landed cost per received unit for this line: base cost plus the freight those
 * units actually froze. This is what WAC should move by, and it is immune to
 * later edits elsewhere on the invoice.
 */
export const receivedUnitLandedCost = (line: FreightLine): number => {
  const received = line.receivedQuantity || 0;
  if (received <= 0) return baseUnitCost(line);
  return baseUnitCost(line) + (line.shippingAbsorbed || 0) / received;
};

/** Total inventory value this line's received units contributed. */
export const receivedLineValue = (line: FreightLine): number =>
  round2(
    baseUnitCost(line) * (line.receivedQuantity || 0) +
      (line.shippingAbsorbed || 0),
  );

export interface InvoiceTotals {
  subTotal: number;
  totalDiscount: number;
  totalTax: number;
  grandTotal: number;
}

/**
 * Invoice-level totals.
 *
 * `grandTotal` is computed from `shippingAndFees` directly rather than by
 * summing line nets. Once freight can be unallocated, the line sum no longer
 * covers the whole bill, and summing it would understate what is owed (and so
 * understate accounts payable).
 */
export const computeInvoiceTotals = (
  items: FreightLine[],
  shippingAndFees: number,
): InvoiceTotals => {
  let subTotal = 0;
  let totalDiscount = 0;
  let totalTax = 0;

  for (const line of activeLines(items)) {
    const ordered = line.orderedQuantity || 0;
    const cost = line.costPriceBeforeTax || 0;
    const discount = (cost * (line.discountPercentage || 0)) / 100;
    const tax = ((cost - discount) * (line.taxRatePercentage || 0)) / 100;

    subTotal += cost * ordered;
    totalDiscount += discount * ordered;
    totalTax += tax * ordered;
  }

  return {
    subTotal: round2(subTotal),
    totalDiscount: round2(totalDiscount),
    totalTax: round2(totalTax),
    grandTotal: round2(
      subTotal - totalDiscount + totalTax + (shippingAndFees || 0),
    ),
  };
};

/**
 * Freight that currently has nowhere to be capitalized: there is nothing left
 * to receive, so the unabsorbed remainder cannot be attached to any goods and
 * is an expense rather than inventory.
 *
 * DERIVED ON READ, never stored. That is deliberate. An earlier version
 * committed this to a field on the invoice and subtracted it from the pool,
 * which stranded the money: delete an unreceived line (remainder written off),
 * then add a new line later, and the new units would absorb nothing because
 * the freight had already been "spent" on a write-off. Deriving it means a
 * reopened invoice simply has somewhere to put that freight again.
 *
 * Returns 0 while units are still expected — the remainder legitimately waits
 * in the pool for them.
 */
export const unallocatedFreight = (invoice: FreightInvoice): number => {
  if (openQuantity(invoice.items) > 0) return 0;
  const remainder = unabsorbedFreight(invoice);
  return Math.abs(remainder) < EPSILON ? 0 : round2(remainder);
};
