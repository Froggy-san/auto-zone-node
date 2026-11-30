/**
 * ONE-OFF BACKFILL: stamp `netCashAmount` on ledger rows written before it
 * became a stored field.
 *
 * It used to be a virtual, derived on read, so no row carries it. Now that it
 * is a real path, old rows read back `undefined` - which is worse than a wrong
 * number in a report, because `$group` skips them silently and the period
 * total comes out short with nothing to show that it did.
 *
 * Nothing is recomputed or corrected here: `netCashAmount` is a restatement of
 * `amount`, `settlementFee` and the direction of `transactionType`, all of
 * which are already on the row and - the ledger being append-only - can never
 * have changed since. Every pre-existing row has no fee at all (the field did
 * not exist), so its net is simply its amount. The script runs the real
 * formula anyway rather than assuming that, so it stays correct if it is run
 * again later.
 *
 * Idempotent: the value is derived from the row itself, so re-running it is a
 * no-op. Writes with `updateOne` on the collection rather than `save()`,
 * deliberately - `save()` would re-run every validator on documents written
 * under older rules (a `cheque` row from before `externalReference` became
 * required would fail), and the ledger is append-only, so touching one field
 * on an existing row is exactly the kind of edit that must not drag anything
 * else with it.
 *
 * Usage, from the backend directory:
 *   npx ts-node --transpile-only src/scripts/backfillNetCashAmount.ts
 *   npx ts-node --transpile-only src/scripts/backfillNetCashAmount.ts --dry-run
 */
import dotenv from "dotenv";
import mongoose from "mongoose";

dotenv.config({ path: "./.env" });

import { applyDnsOverride } from "../utils/dnsOverride";

import {
  FinancialTransaction,
  computeNetCashAmount,
} from "../models/financialTransaction.model";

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
  console.log(
    `✅ Connected${isDryRun ? " (dry run — nothing will be written)" : ""}`,
  );

  const rows = await FinancialTransaction.find()
    .select("amount settlementFee transactionType netCashAmount")
    .lean();
  console.log(`Found ${rows.length} ledger row(s).`);

  let changed = 0;
  let skipped = 0;

  for (const row of rows) {
    const expected = computeNetCashAmount(row);

    if (row.netCashAmount === expected) {
      skipped++;
      continue;
    }

    changed++;
    console.log(
      `${isDryRun ? "[dry]" : "[set]"} ${row._id}: ${row.transactionType} ` +
        `amount ${row.amount}, fee ${row.settlementFee || 0} -> net ${expected}` +
        (row.netCashAmount === undefined
          ? ""
          : ` (was ${row.netCashAmount})`),
    );

    if (!isDryRun) {
      await FinancialTransaction.collection.updateOne(
        { _id: row._id },
        { $set: { netCashAmount: expected } },
      );
    }
  }

  console.log(
    `\nDone. ${changed} row(s) ${isDryRun ? "would be" : "were"} stamped, ${skipped} already correct.`,
  );
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("❌ Backfill failed:", err);
  await mongoose.disconnect();
  process.exit(1);
});
