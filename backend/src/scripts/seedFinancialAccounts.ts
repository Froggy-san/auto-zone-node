/**
 * SEED THE FINANCIAL ACCOUNTS.
 *
 * `FinancialTransaction.account` is required wherever cash moves, so until at
 * least one account exists EVERY money endpoint returns 400 - paying an
 * invoice, taking a service payment, receiving a refund. This is the one piece
 * of starting data the money model cannot work without, which is why it gets a
 * script rather than a line in a README.
 *
 * WHAT IT WRITES. The three kinds of place money actually rests in a garage,
 * which is also why the field is not called `bankAccount`:
 *
 *   cash_drawer        the till            reconciled by counting it
 *   bank               a bank account      reconciled against its statement
 *   processor_balance  a provider balance  reconciled against their dashboard,
 *                                         and that one is the provider OWING
 *                                         us rather than a bank account
 *
 * IDEMPOTENT. Matches on `name`, which is unique on the model, and SKIPS an
 * account that already exists rather than editing it. An account that has been
 * in use has ledger rows pointing at it, and silently changing its `kind` or
 * `clearingSource` would change how every one of those rows reconciles. Change
 * those through `PATCH /financialAccounts/:id`, where you can see what you are
 * doing.
 *
 * PROVIDERS ARE SEEDED `manual`, NOT `webhook`, DELIBERATELY. `clearingSource`
 * answers "who will tell us this money arrived?", and `webhook` means "their
 * server will". No webhook handler exists yet, so nothing could ever move
 * those rows off `pending` and the provider's takings would be invisible to
 * every cash report. `manual` means an admin ticks them off the payout, which
 * is honest and works today. Flip it to `webhook` the day a handler lands.
 *
 * Usage, from the backend directory:
 *   npx ts-node --transpile-only src/scripts/seedFinancialAccounts.ts --dry-run
 *   npx ts-node --transpile-only src/scripts/seedFinancialAccounts.ts
 *
 * EDIT THE LIST BELOW FIRST. The names are what an admin picks from in a
 * dropdown and what you match against a statement, so "CIB current account"
 * beats "Bank". Delete the providers you do not use.
 */
import dotenv from "dotenv";
import mongoose from "mongoose";

dotenv.config({ path: "./.env" });

import { applyDnsOverride } from "../utils/dnsOverride";

import {
  FinancialAccount,
  type FinancialAccountKind,
  type AccountClearingSource,
} from "../models/financialAccount.model";

interface SeedAccount {
  name: string;
  kind: FinancialAccountKind;
  clearingSource: AccountClearingSource;
  externalIdentifier?: string;
  currency?: string;
  notes?: string;
}

// ---------------------------------------------------------------------------
// EDIT ME. One row per place money actually rests.
// ---------------------------------------------------------------------------
const ACCOUNTS: SeedAccount[] = [
  {
    name: "Front till",
    kind: "cash_drawer",
    clearingSource: "immediate",
    notes: "Cash taken at the counter. Reconciled by counting it.",
  },
  {
    name: "Main bank account",
    kind: "bank",
    clearingSource: "immediate",
    // Last four digits are enough to match a statement line and are not a
    // secret; a full account number does not belong in a seed script.
    externalIdentifier: "****0000",
    notes:
      "Transfers and cheques. A cheque drawn on this account is still " +
      "`pending` until it is presented, whatever this clearingSource says - " +
      "there the instrument carries the uncertainty, not the account.",
  },
  // Delete the ones you do not use. A provider balance is NOT a bank account:
  // it is the provider owing us, settled later as one payout.
  {
    name: "Paymob balance",
    kind: "processor_balance",
    clearingSource: "manual",
    notes:
      "Cards and wallets taken online. `manual` until a webhook handler " +
      "exists - see the header.",
  },
];

const main = async () => {
  const dryRun = process.argv.includes("--dry-run");

  const uri = process.env.DATABASE?.replace(
    "<PASSWORD>",
    process.env.DATABASE_PASSWORD ?? "",
  );
  if (!uri) {
    console.error(
      "No DATABASE in .env. Run this from the backend directory, where the .env is.",
    );
    process.exit(1);
  }

  // Node ignores the OS resolver; see utils/dnsOverride. No-op unless

  // DNS_SERVERS is set.

  applyDnsOverride();


  await mongoose.connect(uri);
  console.log(
    "connected" + (dryRun ? "   (DRY RUN - nothing will be written)" : ""),
  );

  const existing = await FinancialAccount.find({})
    .select("name kind clearingSource isActive")
    .lean();

  console.log(`\nalready in the database: ${existing.length}`);
  for (const a of existing)
    console.log(
      `  - ${String(a.name).padEnd(24)} ${String(a.kind).padEnd(18)} ${a.clearingSource}` +
        (a.isActive === false ? "   [closed]" : ""),
    );

  const have = new Set(existing.map((a) => a.name));
  let created = 0;
  let skipped = 0;

  console.log("");
  for (const acc of ACCOUNTS) {
    if (have.has(acc.name)) {
      skipped++;
      console.log(`  skip    ${acc.name}   (already exists - left untouched)`);
      continue;
    }
    if (dryRun) {
      created++;
      console.log(
        `  WOULD   ${acc.name.padEnd(24)} ${acc.kind.padEnd(18)} ${acc.clearingSource}`,
      );
      continue;
    }
    // Through the model, not a raw insert: the schema is the floor, and `kind`
    // and `clearingSource` are required with no default on purpose.
    const doc = await FinancialAccount.create(acc);
    created++;
    console.log(
      `  created ${acc.name.padEnd(24)} ${acc.kind.padEnd(18)} ${acc.clearingSource}   ${doc._id}`,
    );
  }

  console.log(
    `\n${dryRun ? "would create" : "created"}: ${created}   skipped: ${skipped}`,
  );

  if (!dryRun && created > 0) {
    console.log(
      "\nNext: a payment line must name an account whose KIND suits its tender -\n" +
        "  cash          -> cash_drawer\n" +
        "  cheque        -> bank\n" +
        "  bank_transfer -> bank\n" +
        "  card / wallet -> bank or processor_balance\n" +
        "A mismatch is a 400 naming both kinds. See backend/API.md section 7.",
    );
  }

  await mongoose.disconnect();
};

main().catch(async (err) => {
  console.error("\nFAILED:", err?.message ?? err);
  if (err?.errors)
    for (const k of Object.keys(err.errors))
      console.error("  " + k + ": " + err.errors[k].message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
