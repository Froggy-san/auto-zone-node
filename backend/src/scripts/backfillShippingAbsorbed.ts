/**
 * ONE-OFF BACKFILL: freeze the freight that existing invoices have absorbed.
 *
 * Invoices created before the frozen-freight change have no
 * `shippingAbsorbed` on their lines, so every controller would read 0 and
 * behave as if no freight had ever been capitalised into stock.
 *
 * This fills it in with the allocation those invoices were actually created
 * under: a flat `shippingAndFees / Σ orderedQuantity`. (`unallocatedShipping`
 * needs no backfill — it is a virtual, derived from these numbers on read.)
 *
 * It also rewrites `netLineTotal` as base cost only. Old rows had the
 * allocated freight baked into it, which is what made a line total shift
 * whenever a different line on the invoice changed.
 *
 * It does NOT touch stock, WAC or any total: `grandTotal` never depended on the
 * allocation, so supplier balances are unaffected.
 *
 * The script is idempotent (every value is derived from the invoice itself), so
 * it is safe to re-run.
 *
 * Usage, from the backend directory:
 *   npx ts-node --transpile-only src/scripts/backfillShippingAbsorbed.ts
 *   npx ts-node --transpile-only src/scripts/backfillShippingAbsorbed.ts --dry-run
 */
import dotenv from "dotenv";
import mongoose from "mongoose";

dotenv.config({ path: "./.env" });

import { applyDnsOverride } from "../utils/dnsOverride";

import { SupplierInvoice } from "../models/supplierInvoice.model";
import { formatNumberToFixed } from "../utils/helper";
import {
  lineNetTotal,
  unallocatedFreight,
} from "../services/invoiceShipping.service";

const isDryRun = process.argv.includes("--dry-run");

const run = async () => {
  const DB = process.env.DATABASE!.replace(
    "<PASSWORD>",
    process.env.DATABASE_PASSWORD!,
  );
  // Node ignores the OS resolver; see utils/dnsOverride. No-op unless
  // DNS_SERVERS is set.
  applyDnsOverride();

  await mongoose.connect(DB);
  console.log(`✅ Connected${isDryRun ? " (dry run — nothing will be written)" : ""}`);

  const invoices = await SupplierInvoice.find().select(
    "invoiceNumber shippingAndFees unallocatedShipping items",
  );
  console.log(`Found ${invoices.length} invoice(s).`);

  let changed = 0;
  let skipped = 0;

  for (const invoice of invoices) {
    const shipping = invoice.shippingAndFees || 0;

    const orderedTotal = invoice.items
      .filter((i) => !i.isReturned)
      .reduce((sum, i) => sum + (Number(i.orderedQuantity) || 0), 0);

    // The flat rate these invoices were originally allocated under.
    const rate = orderedTotal > 0 ? shipping / orderedTotal : 0;

    let touched = false;

    for (const item of invoice.items) {
      const received = Number(item.receivedQuantity) || 0;
      const expected = item.isReturned
        ? 0
        : formatNumberToFixed(received * rate, 2);

      if ((Number(item.shippingAbsorbed) || 0) !== expected) {
        item.shippingAbsorbed = expected;
        touched = true;
      }

      // netLineTotal no longer carries freight: old rows baked the allocated
      // shipping into it, which made the line total move whenever another line
      // changed. Recompute it as base cost only (cost - discount + tax).
      const expectedNet = lineNetTotal(item);
      if (formatNumberToFixed(item.netLineTotal || 0, 2) !== expectedNet) {
        item.netLineTotal = expectedNet;
        touched = true;
      }
    }

    if (!touched) {
      skipped++;
      continue;
    }

    changed++;
    console.log(
      `${isDryRun ? "[dry]" : "[set]"} ${invoice.invoiceNumber}: ` +
        `rate ${formatNumberToFixed(rate, 4)}/unit, ` +
        `absorbed ${invoice.items.map((i) => i.shippingAbsorbed).join("/")}` +
        `, netLineTotal ${invoice.items.map((i) => i.netLineTotal).join("/")}` +
        // Derived, so this is a read-out rather than something being written.
        `, unallocated ${unallocatedFreight({ shippingAndFees: shipping, items: invoice.items })}`,
    );

    if (!isDryRun) {
      // validateModifiedOnly keeps the script from tripping over unrelated
      // validation on old documents.
      await invoice.save({ validateModifiedOnly: true });
    }
  }

  console.log(
    `\nDone. ${changed} invoice(s) ${isDryRun ? "would be" : "were"} updated, ${skipped} already correct.`,
  );
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("❌ Backfill failed:", err);
  await mongoose.disconnect();
  process.exit(1);
});
