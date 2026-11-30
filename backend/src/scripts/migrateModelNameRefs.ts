/**
 * ONE-OFF MIGRATION: rewrite stored model names after MODEL_NAMES went
 * PascalCase singular.
 *
 * Three fields PERSIST a Mongoose model name inside documents, because they
 * are polymorphic (`refPath`) pointers:
 *
 *   StockLog.referenceType
 *   FinancialTransaction.referenceType
 *   FinancialTransaction.appliedCreditDocumentType
 *
 * An old row holding "supplierInvoices" no longer matches any registered
 * model, so populating it throws MissingSchemaError, and the schema enum now
 * rejects that value on any save. This remaps them.
 *
 * Collections themselves did NOT move (Mongoose lowercases and pluralizes the
 * model name, so "products" and "Product" both resolve to `products`). The one
 * exception is ProductSold: `productssolds` -> `productsolds`. That collection
 * was empty, so nothing is migrated for it; the old empty collection can be
 * dropped by hand.
 *
 * Idempotent: re-running matches nothing the second time.
 *
 * Usage, from the backend directory:
 *   npx ts-node --transpile-only src/scripts/migrateModelNameRefs.ts --dry-run
 *   npx ts-node --transpile-only src/scripts/migrateModelNameRefs.ts
 */
import dotenv from "dotenv";
import mongoose from "mongoose";

dotenv.config({ path: "./.env" });

import { applyDnsOverride } from "../utils/dnsOverride";

// old stored value -> new model name. Values already PascalCase (StockLog,
// DebitCreditNote) are absent because they never changed.
const RENAMES: Record<string, string> = {
  financialTransaction: "FinancialTransaction",
  supplier: "Supplier",
  supplierReturn: "SupplierReturn",
  supplierInvoices: "SupplierInvoice",
  serviceStatuses: "ServiceStatus",
  services: "Service",
  serviceFees: "ServiceFee",
  sales: "Sale",
  products: "Product",
  productTypes: "ProductType",
  productsSold: "ProductSold",
  productBrands: "ProductBrand",
  stockAdjustment: "StockAdjustment",
  users: "User",
  categories: "Category",
  cars: "Car",
  carMakers: "CarMaker",
  carModels: "CarModel",
  carGenerations: "CarGeneration",
};

// collection -> fields holding a model name
const TARGETS: { collection: string; fields: string[] }[] = [
  { collection: "stocklogs", fields: ["referenceType"] },
  {
    collection: "financialtransactions",
    fields: ["referenceType", "appliedCreditDocumentType"],
  },
];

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
  const db = mongoose.connection.db!;
  console.log(
    `Connected${isDryRun ? " (dry run - nothing will be written)" : ""}`,
  );

  // Written against the raw driver on purpose: these documents hold values the
  // new schema enums would reject, so they must not go through Mongoose.
  const existing = (await db.listCollections().toArray()).map((c) => c.name);

  let totalUpdated = 0;
  for (const { collection, fields } of TARGETS) {
    if (!existing.includes(collection)) {
      console.log(`- ${collection}: collection does not exist yet, skipping`);
      continue;
    }
    const coll = db.collection(collection);

    for (const field of fields) {
      for (const [from, to] of Object.entries(RENAMES)) {
        const count = await coll.countDocuments({ [field]: from });
        if (count === 0) continue;

        console.log(
          `${isDryRun ? "[dry]" : "[run]"} ${collection}.${field}: ${count} x "${from}" -> "${to}"`,
        );
        if (!isDryRun) {
          const res = await coll.updateMany(
            { [field]: from },
            { $set: { [field]: to } },
          );
          totalUpdated += res.modifiedCount;
        } else {
          totalUpdated += count;
        }
      }
    }
  }

  console.log(
    `\nDone. ${totalUpdated} field value(s) ${isDryRun ? "would be" : "were"} rewritten.`,
  );
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("Migration failed:", err);
  await mongoose.disconnect();
  process.exit(1);
});
