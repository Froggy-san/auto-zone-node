# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Scope

This directory is the **backend** of the `auto-zone-node` repo (the git root is one level up and also contains `frontend/`). It is an Express 5 + TypeScript + Mongoose REST API for an auto-parts store / garage ERP: products and stock, cars, workshop services, supplier purchase invoices, supplier returns, and financial transactions.

## Commands

```bash
npm run dev      # ts-node-dev --respawn --transpile-only src/server.ts (no type-checking)
npm run build    # tsc -> dist/
npx tsc --noEmit # type-check only
```

There is no test setup (`npm test` is a placeholder) and no linter/formatter config; the code is Prettier-formatted by convention (double quotes, trailing commas).

### Current build state

`npm run build` **fails today** — don't assume you broke it. Two categories:

- ~110 `TS6133`/`TS6196` "declared but never read" errors, because `tsconfig.json` sets `noUnusedLocals` and `noUnusedParameters` and the code is full of unused `req`/`res`/`next` params and parked imports. When type-checking your own change, filter: `npx tsc --noEmit 2>&1 | grep -v "TS6133\|TS6196"`.
Everything is now wired: all routers are mounted in [src/app.ts](src/app.ts) (71 routes) and the app boots. Money endpoints live under `/api/v1/financialTransactions` — invoice pay / write-off, return refunds, debit-note pay, credit-note refund and refund-method, service payments and refunds, plus `POST /:transactionId/reverse` and read-only `GET` views of the ledger.

### Environment

`.env` at the backend root (loaded in [src/server.ts](src/server.ts) before `app` is imported). Keys: `NODE_ENV`, `PORT`, `FRONTEND_URL`, `DATABASE` (connection string containing the literal `<PASSWORD>` placeholder), `DATABASE_PASSWORD`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `JWT_COOKIE_EXPIRES_IN`, `MAIL_TRAP_*`, `EMAIL_FROM`. Optional: `SUPPLIER_BALANCE_STRATEGY` = `accumulate` | `derive` | `shadow` (default `shadow`; see the money model below).

MongoDB must be a **replica set** — most write paths use multi-document transactions.

## Architecture

### Request pipeline

`route → protect/restrictTo → multer upload → ensureArray → validate(zodSchema) → controller (catchAsync) → globalErrorHandler`

- **Routes** ([src/routes/](src/routes/)) mount under `/api/v1/<resource>` in [src/app.ts](src/app.ts). Protected routers call `router.use(protect, restrictTo("admin"))` once at the top rather than per-route.
- **`validate(schema)`** ([src/middleware/validateMiddleware.ts](src/middleware/validateMiddleware.ts)) parses `{ body, query, params }` with a Zod schema and **writes the transformed result back onto `req.body`/`req.params`** — so schemas with `.transform()`/coercion are the intended way to normalize input. `req.query` is deliberately *not* overwritten (Express 5 makes it read-only). On failure it also deletes any files multer already wrote to disk.
- Zod schemas live in [src/validators/](src/validators/); shared pieces (`objectIdSchema`, `paramIdSchema`, `deleteMultipleIdsSchema`, `carray`) are in [src/validators/commen.ts](src/validators/commen.ts) (note the spelling).
- **`catchAsync`** wraps every async handler; throw/`next()` an `AppError(message, statusCode)` ([src/utils/appError.ts](src/utils/appError.ts)) and [src/controllers/error.controller.ts](src/controllers/error.controller.ts) converts Zod / Mongoose validation / duplicate-key (11000) errors into the `{ status, message }` envelope.
- Responses are Jsend-ish: `{ status: "success", data: { data, pagination? } }`.

### Generic CRUD + querying

[src/utils/controllerFactory.ts](src/utils/controllerFactory.ts) exports `getAll`, `getOne`, `createOne`, `updateOne`, `deleteOne`. `getAll(Model, populateOptions?, options?)` composes [src/utils/apiFeatures.ts](src/utils/apiFeatures.ts) (`filter → limitFields → sort → paginate`) and returns pagination metadata; `getOne(Model, populate?, shouldFetchNextPrev?)` can additionally return neighbour `nextId`/`prevId` for detail-page navigation.

`APIFeatures` rewrites bare query operators into Mongo ones via regex on the JSON string (`gte|gt|lte|lt|or|in|regex|options` → `$gte`, …), so the frontend sends `?price[gte]=100&name[regex]=bosch`. `app.set("query parser", "extended")` (qs) is what makes nested/array query params parse. Defaults: sort `-createdAt`, limit 100, `select("-__v")`.

Simple resources (suppliers, categories, brands, types, statuses) are pure factory wiring. The domain-heavy ones (`supplierInvoice`, `service`, `supplierReturn`, `productSold`, `stockAdjustment`, `financialTransaction`) are hand-written.

### Stock, WAC and audit trail — the core invariant

Any code path that changes `Product.stock` must go through the shared helpers in [src/controllers/product.controller.ts](src/controllers/product.controller.ts) and run inside a transaction:

- `updateProductsStock(newStocks, session)` / `updateAndLogProductStocks(logs, session)` — a `bulkWrite` of `$inc: { stock }` with a guard filter (`stock: { $gte: |change| }` on decrements), `ordered: true`, and a `matchedCount !== logs.length` check that throws to abort the transaction. This is the oversell protection; don't bypass it with a direct `Product.updateOne`.
- Every movement writes a **`StockLog`** ([src/models/stockLogsModel.ts](src/models/stockLogsModel.ts)) carrying `change`, `previousStock`/`currentStock`, `previousWac`/`currentWac`, `unitCost`, `totalValueChange`, a `reason` from `STOCK_CHANGE_REASON`, and a polymorphic `referenceId` + `referenceType` (`refPath`). Adding a new stock-mutating flow means adding a reason to that enum.
- Inventory is valued by **weighted average cost** (`Product.weightedAverageCost`, 4 decimals via `formatNumberToFixed`): `newWac = (oldWac * oldStock + incomingValue) / newStock`, recomputed on receive, cost adjustment, invoice/item edit and delete. The supplier-invoice controller is almost entirely this arithmetic.
- `isStockTouched()` ([src/controllers/stockLogs.controller.ts](src/controllers/stockLogs.controller.ts)) checks whether a consuming movement happened after a given date before allowing a retroactive edit/delete of a receipt — use it rather than reversing stock blindly.
- `Product.isAvailable` is derived from `stock > 0` (both in the bulk helpers and a `pre("save")` hook).

### Transactions

Wrap multi-document writes in `runTransactionWithRetry(async (session) => {...})` ([src/utils/transactionRetry.ts](src/utils/transactionRetry.ts)) — it retries `TransientTransactionError` up to 5 times with backoff and always ends the session. Pass `session` down into *every* query inside, including `Counter.findByIdAndUpdate` in pre-hooks (`this.$session()`).

### Document numbering

`INV-<year>-0001`, `RET-…`, service numbers, etc. are generated in Mongoose `pre("validate")` hooks that `$inc` an upserted [src/models/counter.model.ts](src/models/counter.model.ts) document keyed `<name>_<year>`, session-aware.

### Supplier invoice / return / money model

- [src/models/supplierInvoice.model.ts](src/models/supplierInvoice.model.ts) deliberately tracks **three independent statuses**: `status` (paperwork: draft/submitted/approved/canceled), `fulfillmentStatus` (physical goods: pending/partially-received/received/returned/canceled), and `paymentStatus` (money: unpaid/partially_paid/paid/refunded/partially_refunded/overpaid). Received quantities are rejected while the document status is draft/submitted/canceled. `determinePaymentStatus` / `determineSupplierInvoiceFulfillmentStatus` in the controller derive the latter two — recompute via them instead of setting the fields ad hoc.
- **An approved invoice's `grandTotal` never changes.** Post-approval cost corrections become a `DebitCreditNote` (`adjustSupplierItemCost`); returned goods become a `SupplierReturn`. A paid invoice is never re-opened by either.
- **Freight is frozen at receipt** ([src/services/invoiceShipping.service.ts](src/services/invoiceShipping.service.ts)). `shippingAndFees` is not re-spread on every edit: units absorb their share when they are received, stored on the line as `shippingAbsorbed`, and that number is never re-allocated. Only unabsorbed freight is spread, over units not yet received (`currentFreightRate`); when nothing is left to receive, the remainder shows up as `invoice.unallocatedShipping` instead of inflating remaining stock. **That field is a virtual, derived by `unallocatedFreight()` — never store it.** Committing it would strand the money: delete the last open line (remainder written off), add a line later, and the new units would absorb nothing. Deriving it means a reopened invoice can use that freight again. Reverse stock value with `receivedLineValue()`/`shippingAbsorbed`, never with a freshly computed rate. Editing `shippingAndFees` itself is a *bill correction*: received lines are re-stamped at `uniformFreightRate()` and their WAC adjusted, but only where `isStockTouched` is false. `grandTotal` always comes from `computeInvoiceTotals()` (`subTotal − discount + tax + shippingAndFees`), never from summing line nets, because unallocated freight is still owed. **`item.netLineTotal` excludes freight** — it is base cost (`cost − discount + tax`) × ordered, so it only moves when that line changes, never because another line was received, added or deleted. For landed cost use `shippingAbsorbed` / `receivedLineValue()` / `receivedUnitLandedCost()`. Existing data is migrated by `npx ts-node --transpile-only src/scripts/backfillShippingAbsorbed.ts`.
- **Short-close** (`shortCloseSupplierItem`, `PATCH /supplierInvoices/:invoiceId/items/:itemId/short-close`) handles "the rest of this line is never arriving". Approved invoices only — before approval just lower `orderedQuantity`. It flags `item.isShortClosed` (so fulfillment counts the line as done at `receivedQuantity`, and its undelivered units leave the freight pool, surfacing their freight as `unallocatedShipping`), raises a **credit note** for the undelivered goods value (base cost only — freight shipped with the goods that arrived), and applies that credit to the same invoice up to its outstanding balance. Without it an invoice sticks at `partially-received` / `partially_paid` forever. **A short-closed line is settled and immutable**, because a credit note describes it: `updateSupplierItem`, `deleteSupplierItem`, `updateSupplierInvoice` (for that line) and `deleteSupplierInvoice` all reject it, and `adjustSupplierItemCost` prices the variance on `receivedQuantity` rather than `orderedQuantity`, since the undelivered units were already credited out. There is no reopen endpoint: unexpected arrivals go on a new invoice. The body's `refundMethod` decides only what happens to the **remainder** (value already paid for): `supplier_credit` (default) makes it spendable store credit, while a cash-like method means the supplier pays it back — recorded later by `receiveCreditNoteRefund` (`PATCH /supplierInvoices/notes/:noteId/receive-refund`, which lives on that router only because the financial router is not mounted yet).
- **`DebitCreditNote.refundMethod`** (credit notes only; the model hook clears it on debit notes) is the same idea as on a `SupplierReturn`: a cash-refund note is **not** counted toward `availableStoreCredit` and is not drawable by `allocateSupplierStoreCredit`, because money that has not arrived cannot be spent — it counts toward `pendingSupplierRefunds` instead. Three places enforce that and must stay in step: `noteContribution()`, the note aggregations in `computeSupplierBalances()`, and the FIFO query in `allocateSupplierStoreCredit()`. It is the **only** mutable field on a note (`updateCreditNoteRefundMethod`, `PATCH /supplierInvoices/notes/:noteId/refund-method`), because it is a decision about the future; wrong amounts are corrected with another note, never by rewriting one. Switching it moves the remainder between `availableStoreCredit` and `pendingSupplierRefunds`.
- **The ledger is append-only.** Rows are never edited or deleted; `getAll`/`getOne` are the only read paths and there is no update/delete. A mistake is cancelled by `reverseFinancialTransaction` (`POST /financialTransactions/:transactionId/reverse`), which writes a **mirror row** (opposite `transactionType`, same amount, linked by `reversalOf`), stamps the original with `reversedByTransaction` so it cannot be reversed twice, and **walks back everything the original moved**: the document it settled, any credit document it drew from, and the supplier balances. Reversing a reversal is rejected; to fix an amount, reverse and re-record. `MAX_WRITE_OFF_LIMIT` ([src/constants.ts](src/constants.ts)) caps both the invoice and the return write-off.
- Money is recorded as **`FinancialTransaction`** rows ([src/models/financialTransaction.model.ts](src/models/financialTransaction.model.ts)). One row = one *settlement* of a document (`referenceType`/`referenceId`). Rules: supplier refunds are `refund_in` (never `income`); customer refunds are `refund_out`; creating store credit writes **no** row (the return/note is the record); spending store credit is an `expense` row with `paymentMethod: "supplier_credit"` and `appliedCreditDocumentType`/`Id` naming the one document drawn from. `supplier_credit` and `write_off` rows move no cash, so cash reports must filter on `CASH_PAYMENT_METHODS`.
- A `SupplierReturn` has **two independent restocking fees**, each deducted exactly once: `items[].lineRestockingFee` comes off inside that line's `netLineRefund` (so it is already inside `subTotalRefund`), and `totalRestockingFees` is a separate charge on the **whole return**, supplied by the admin like `returnShippingCost` and deducted only in `grandTotalRefund`. `totalRestockingFees` is **not** the sum of the line fees — making it so deducted them twice and under-claimed every refund by the fee. The roll-up of line fees is the `totalLineRestockingFees` virtual, for display only.
- A `SupplierReturn` uses exactly one tracker: `supplier_credit` returns use `creditApplied`/`creditStatus` (credit granted on `completed`, spent via `paySupplierInvoice`); cash-like returns use `refundAmountReceived`/`refundStatus` (via `receiveSupplierRefund`). The other status is `not_applicable`. Both statuses, and `DebitCreditNote.status` (from `amountSettled`), are derived in `pre("validate")` hooks; don't set them by hand.
- **`Supplier.pendingSupplierRefunds`** is the third balance: cash the supplier owes and is paying back rather than letting you spend — `Σ (grandTotalRefund − refundAmountReceived)` over **completed** cash-like returns + `Σ (totalAmount − amountSettled)` over open cash-refund credit notes. Deliberately separate from `availableStoreCredit`, which is spendable now. Reduced by `receiveSupplierRefund`, `receiveCreditNoteRefund` and `writeOffSupplierReturnBalance`; use `returnPendingRefundContribution()` / `noteContribution().pendingRefunds` for the before/after snapshots.
- **`Supplier.totalUnpaidInvoices` / `availableStoreCredit` are a cache, written only by [src/services/supplierBalance.service.ts](src/services/supplierBalance.service.ts)**; its header defines both formulas. Controllers snapshot `invoiceUnpaidContribution()` / `returnStoreCreditContribution()` before mutating, then call `syncSupplierBalances(supplierId, delta, session)` after saving. Spending credit goes through `allocateSupplierStoreCredit()` (FIFO over the documents). `SUPPLIER_BALANCE_STRATEGY` picks `$inc` deltas, full recompute, or `shadow` (deltas + a logged `[supplier-balance drift]` comparison). `POST /suppliers/reconcile` and `/suppliers/:id/reconcile` recompute from source.
- Services ([src/models/service.model.ts](src/models/service.model.ts)) are workshop jobs: labour fees (`serviceFees`) + parts (`productsSold`), with totals recomputed by `updateServiceTotals()`. Service status ObjectIds are hardcoded seeds in [src/constants.ts](src/constants.ts) (`SERVICE_STATUS_DONE_ID`, …) — the code branches on them, so those documents must exist in the DB.

### Auth

JWT in an `autoZoneToken` httpOnly cookie (also accepted as `Bearer`). [src/controllers/auth.controller.ts](src/controllers/auth.controller.ts) provides `protect`, `isLoggedIn`, `restrictTo(...roles)`, password reset via Mailtrap ([src/utils/email.ts](src/utils/email.ts)). `req.user` is typed by a `declare global { namespace Express { interface Request { user?: IUser } } }` block inside [src/models/userModel.ts](src/models/userModel.ts). Roles are `admin | user`.

### File uploads

multer memory storage → `sharp` resize/convert → written under `public/uploads/{products,cars,avatars}`, served at `/uploads`. Controllers export a `uploadX` (multer) + `convertX` (sharp) middleware pair that routes chain before `validate`. `ensureArray([...fields])` ([src/middleware/ensureArrayMiddleware.ts](src/middleware/ensureArrayMiddleware.ts)) normalizes multipart fields that arrive as a single value instead of an array. Orphaned files are cleaned up with `deleteFiles()` from [src/utils/helper.ts](src/utils/helper.ts).

## Conventions and traps

- File naming is mid-migration: new files are `name.controller.ts` / `name.model.ts` / `name.validator.ts`, older ones are still `userController.ts`, `userModel.ts`, `stockLogsModel.ts`, `productValidator.ts`. Follow the dotted form for new files; the working tree currently shows the old copies as deleted and the new ones untracked.
- Mongoose model names are **PascalCase singular** (`Product`, `SupplierInvoice`, `CarMaker`) and centralized in [src/@types/modelNames.ts](src/@types/modelNames.ts) as `MODEL_NAMES`, the source of truth for `ref`, `refPath` enums and populate `model` options. Always reference the **model** name, never the collection name; it is case sensitive. Mongoose derives the collection by lowercasing and pluralizing, so `Product` → `products` and `SupplierInvoice` → `supplierinvoices` (one word, no camelCase). **Renaming a model value needs a data migration**, because `StockLog.referenceType`, `FinancialTransaction.referenceType` and `appliedCreditDocumentType` persist model names inside documents — see [src/scripts/migrateModelNameRefs.ts](src/scripts/migrateModelNameRefs.ts). `MODEL_NAMES.SALE` has no model registered yet, and [src/models/restockingModel.ts](src/models/restockingModel.ts) is dead code (never imported, and its refs point at names that no longer exist).
- Enums are declared as `const X = [...] as const` next to the schema with a derived `type X = (typeof X)[number]`; import those instead of retyping string unions.
- Large controllers keep long blocks of commented-out previous implementations (supplierInvoice.controller.ts is ~6k lines, over half commented). When editing, check whether the code you're reading is live or parked.
- Express 5: a thrown error in an async handler still needs `catchAsync`; `req.query` is a getter — build a new object rather than assigning to it.
- `express-mongo-sanitize` and the rate limiter are imported in `app.ts` but commented out.
- Money/cost values are rounded with `formatNumberToFixed(value, 4)` before persisting; keep that consistent so WAC comparisons (`!==`) behave. Currency amounts (totals, payments, balances) use 2 decimals.
- In Zod 4, `.partial()` keeps inner `.default()`s, so a PATCH schema built from a create schema with defaults will silently overwrite fields the client didn't send. Build update schemas from a default-free base (see [src/validators/supplier.validation.ts](src/validators/supplier.validation.ts)).
- Send the response **after** `runTransactionWithRetry` resolves (return data from the callback). Responding inside the callback replies before commit, and a transient-error retry would then send twice.
- **PATCH handlers must not read request fields with a default.** `const { fee = 0 } = req.body` turns "not sent" into "set to 0", silently wiping stored values; use `req.body.x ?? doc.x`. Likewise an array of sub-documents in a PATCH body is a **partial** list: merge it into the stored array **by the sub-document's own `_id`** (`updateSupplierReturn`, which requires `_id` on every line sent) rather than assigning it, or unsent lines are deleted. Do not key on a business field: a `SupplierReturn` may carry several lines against the **same** `invoiceItemId` on purpose (5 units back as defective at full refund, 2 as excess stock at a lower rate — one shipment, two `reason`s and two rates), so keying on it applies one edit to every line sharing it and collapses two sent lines into one. Merge *before* validating quantities, since the kept lines consume the same invoice/shelf limits and the "other drafts" query excludes the document being edited.
