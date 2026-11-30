/**
 * ONE-OFF BACKFILL: stamp `clearingStatus` on ledger rows written before the
 * field existed.
 *
 * THIS ONE IS NOT COSMETIC. `clearedCashFilter()` matches
 * `clearingStatus: "cleared"`, and a row where the path is missing matches
 * nothing - so until this runs, every pre-existing payment is invisible to
 * every cash report. A figure that is silently short is worse than one that is
 * obviously wrong, which is the same reason `backfillNetCashAmount` exists.
 *
 * WHAT IT ASSUMES, AND WHY THAT IS SAFE. It runs `deriveClearingStatus`, the
 * same function the model uses on a new row, so a cheque becomes `pending` and
 * everything else becomes `cleared` or `not_applicable`. For every method but
 * `cheque` that is simply correct. For a cheque it is a judgement: the row was
 * recorded before clearing was tracked, so nobody ever said whether it
 * cleared, and `pending` is the honest answer - it puts the cheque on the
 * outstanding report where someone can look it up against a statement and
 * mark it, rather than asserting it cleared on no evidence. On a garage with a
 * handful of historical cheques that is a few minutes of work; the opposite
 * default would quietly bake in a number nobody checked.
 *
 * Pass `--cheques-cleared` if the historical cheques are known to have gone
 * through and you would rather not walk them one by one.
 *
 * Idempotent: rows that already carry a status are left exactly as they are,
 * so re-running never un-clears something an admin has since marked.
 *
 * Writes through `.collection.updateOne` rather than `save()`, deliberately:
 * `save()` would re-run every current validator against rows written under
 * older rules, and on an append-only table a one-field touch must not drag
 * anything else with it.
 *
 * Usage, from the backend directory:
 *   npx ts-node --transpile-only src/scripts/backfillClearingStatus.ts
 *   npx ts-node --transpile-only src/scripts/backfillClearingStatus.ts --dry-run
 *   npx ts-node --transpile-only src/scripts/backfillClearingStatus.ts --cheques-cleared
 */
import dotenv from "dotenv";
import mongoose from "mongoose";

dotenv.config({ path: "./.env" });

import { applyDnsOverride } from "../utils/dnsOverride";

import {
  FinancialTransaction,
  deriveClearingStatus,
} from "../models/financialTransaction.model";

const isDryRun = process.argv.includes("--dry-run");
const chequesCleared = process.argv.includes("--cheques-cleared");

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
    `✅ Connected${isDryRun ? " (dry run — nothing will be written)" : ""}` +
      `${chequesCleared ? " [historical cheques will be marked cleared]" : ""}`,
  );

  // Only rows that have no status at all. A row an admin has already cleared
  // or bounced must never be touched.
  const rows = await FinancialTransaction.find({
    clearingStatus: { $exists: false },
  })
    .select("paymentMethod transactionDate amount")
    .lean();

  console.log(`Found ${rows.length} row(s) with no clearing status.`);

  let changed = 0;
  const tally: Record<string, number> = {};

  for (const row of rows) {
    const derived = deriveClearingStatus(row.paymentMethod);
    const status =
      chequesCleared && derived === "pending" ? "cleared" : derived;

    tally[status] = (tally[status] || 0) + 1;
    changed++;

    if (status === "pending") {
      // Worth naming individually: each of these is a cheque somebody has to
      // look up on a statement.
      console.log(
        `  ⚠ outstanding ${row.paymentMethod} ${row.amount} dated ` +
          `${row.transactionDate?.toISOString().slice(0, 10) ?? "unknown"} (${row._id})`,
      );
    }

    if (!isDryRun) {
      await FinancialTransaction.collection.updateOne(
        { _id: row._id },
        {
          $set: {
            clearingStatus: status,
            // A cleared cheque needs a clearing date, and the only one the
            // data can support is its own value date. Not invented for the
            // other methods: they were already settled when recorded, so
            // `clearedAt` would add nothing a reader cannot see.
            ...(status === "cleared" && derived === "pending"
              ? { clearedAt: row.transactionDate }
              : {}),
          },
        },
      );
    }
  }

  console.log(
    `\nDone. ${changed} row(s) ${isDryRun ? "would be" : "were"} stamped: ` +
      Object.entries(tally)
        .map(([k, v]) => `${v} ${k}`)
        .join(", "),
  );
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("❌ Backfill failed:", err);
  await mongoose.disconnect();
  process.exit(1);
});
