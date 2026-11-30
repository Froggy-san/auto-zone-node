# API contract

The HTTP surface of the `auto-zone-node` backend, written for whoever builds a
client against it — a person or an agent.

**This file is the contract, not the reasoning.** Where a rule looks arbitrary,
[CLAUDE.md](CLAUDE.md) says why it exists. The source is always the final word:
if this file and the code disagree, the code is right and this file is a bug.

---

## 1. Talking to it

```
Base URL        import.meta.env.VITE_API_URL  +  /api/v1
Auth            JWT in an httpOnly cookie named `autoZoneToken`
                (a `Authorization: Bearer <token>` header is also accepted)
CORS            origin = process.env.FRONTEND_URL, credentials: true
Body limit      10kb JSON. File uploads go as multipart/form-data.
Static files    /uploads/... (product, car and avatar images)
```

Because the token is an **httpOnly cookie**, every request must opt in to
sending it. There is no token in JS to attach by hand:

```ts
fetch(url, { credentials: "include" })        // fetch
axios.get(url, { withCredentials: true })     // axios
```

Omit that and you get a 401 on every protected route, which is almost every
route. `FRONTEND_URL` must match the browser origin exactly or the browser
discards the cookie without telling you why.

### Roles

`admin | user`. Most domain routers are `protect, restrictTo("admin")` applied
once at the top, so a `user` gets 403 on the whole router, not per route.

---

## 2. Response envelopes

There are **three** shapes, and they are not interchangeable. The nesting is
the part people get wrong.

**A list** (every `GET /<resource>`):

```jsonc
{
  "status": "success",
  "data": {
    "data": [ /* documents */ ],
    "pagination": { "currentPage": 1, "totalPages": 7, "totalCount": 132, "limit": 20 }
  }
}
```

**One document** (`GET /<resource>/:id`):

```jsonc
{
  "status": "success",
  "data": { "data": { /* document */ }, "nextId": "…|null", "prevId": "…|null" }
}
```

`nextId` / `prevId` are the neighbours by `_id`, for prev/next buttons on a
detail page. They are only present where the route asks for them.

**Create / update** (`POST`, `PATCH` through the factory):

```jsonc
{ "status": "success", "data": { "data": { /* document */ } } }
```

> **The list payload is `data.data`, NOT `data.<resourceName>`.**
> `res.json().data` gives you `{ data, pagination }`. There is no `products`,
> `suppliers` or `invoices` key anywhere in the envelope — reading one yields
> `undefined`, and `data?.products || []` then renders an empty list for ever
> with no error to debug. Destructure as `const { data: rows, pagination } =
> body.data`.

**Hand-written handlers** (the money and workflow endpoints) do not all use the
factory. Several reply `{ message, data }` or `{ status, data: { … } }`
directly — `GET /financialTransactions/summary` is its own shape, documented in
§7. Check the handler when in doubt.

### Errors

```jsonc
{ "status": "fail", "message": "A human sentence naming what is wrong." }
```

`message` is written to be shown to the admin verbatim. It names the product,
the document number and both figures where a comparison failed, so do not
replace it with a generic string.

`HttpCode` is a **closed set** — the only statuses the API raises deliberately:

| | |
|---|---|
| `400` | the request is wrong: bad payload, a guard refused, a state transition is not allowed |
| `401` | not logged in, or the cookie was not sent |
| `403` | logged in, wrong role |
| `404` | no such document |
| `405` | the route exists but deliberately has no such verb (see §8) |
| `409` | lost a race, or a delete is blocked by references |
| `500` | unexpected |

A Zod failure, a Mongoose validation failure and a duplicate-key (E11000) are
all converted into that same envelope, so a client never needs to parse a
Mongo error.

---

## 3. The query contract (lists)

`GET /<resource>?…` supports filtering, sorting, field selection and
pagination. Nested params are parsed with `qs`, so build the URL with
`qs.stringify` rather than by hand.

### Filtering

Any schema field can be matched for equality:

```
?isArchived=false&supplier=65f1…&status=approved
```

Operators are **nested one level under the field**:

```
?price[gte]=100&price[lte]=500
?name[regex]=bosch&name[options]=i
?category[in][]=65f1…&category[in][]=65f2…
?shortCloseNoteId[exists]=false
```

Supported: `gte gt lte lt ne nin in or and exists regex options`.

**Both the bare and the `$`-prefixed form work.** The server rewrites bare
operator *keys* into Mongo ones, and a key that already starts with `$` is left
alone — so `?price[gte]=100` and `?price[$gte]=100` are equivalent. Prefer one
and stay consistent.

Only **keys** are rewritten, never values, which is deliberate: `in`, `or`,
`and` and `options` are ordinary English words, and rewriting them inside
values would turn a search for `made in japan` into `made $in japan`.

Values stay strings on the wire. Mongoose casts them against the schema when
the query runs — that is what turns `"100"` into a number, a hex string into an
ObjectId and `exists=false` into the boolean `false`. You do not need to coerce
anything client-side.

### Sorting, fields, paging

```
?sort=-createdAt,name        leading - is descending; default is -createdAt
?fields=name,stock,listPrice __v is always stripped
?page=2&limit=20             default limit 100
```

### Two limits worth knowing

**Arrays cap at 200 entries.** Past that, `qs` does not error — it returns an
*object keyed by index*, which reaches Mongo as `{ $in: { "0": … } }` and
matches nothing. A filter over 201 ids silently returns an empty list. Chunk
long id lists into separate requests.

**Virtuals are not filterable.** `find` queries stored fields only, so
`selfApproved`, `isReversal`, `cancellationType`, `valuationDrift`,
`unallocatedShipping`, `costingVariance`, `realReturnCost` and the other
computed values are present in responses but cannot be used as query
parameters. `netCashAmount` *is* stored and therefore *is* filterable
(`?netCashAmount[gte]=1000`).

---

## 4. Four rules that corrupt data silently if you get them wrong

These are the ones with no error message to guide you.

### 4.1 An array of sub-documents in a PATCH body is a PARTIAL list

`items` on a PATCH is **merged into the stored array by each sub-document's own
`_id`** — it does not replace it.

```jsonc
// PATCH /supplierReturns/:id  — edits ONE line, keeps the rest
{ "items": [ { "_id": "65f1…", "quantity": 3 } ] }
```

- A line you **omit is kept**, not deleted.
- `PATCH /supplierReturns/:id` **requires `_id` on every line sent**.
- Removal is **explicit**: `removeItemIds` on a stock adjustment. A supplier
  return's lines are not removable while it is a draft — edit the quantity.
- `PATCH /stockAdjustments/:id` allows a line **without** `_id`, which means
  "add a new line" (a count sheet grows as the shelf is walked).

Do **not** key your own merge on a business field. A supplier return may carry
several lines against the **same `invoiceItemId` on purpose** — 5 units back as
defective at full refund, 2 as excess stock at a lower rate: one shipment, two
reasons, two rates. Keying on it applies one edit to every line sharing it and
collapses two lines into one.

### 4.2 Never send a field you do not mean to change

A PATCH handler reads `req.body.x ?? stored.x`. Sending `0`, `""` or `null`
sets that value. Build PATCH bodies from *dirty fields only* — with
react-hook-form, `formState.dirtyFields`, not the whole `getValues()`.

### 4.3 Booleans must be real booleans or the strings `"true"` / `"false"`

The server maps `"true"`/`"false"` to booleans and **reports anything else**
rather than coercing it. `1`, `0`, `"yes"`, `"on"` are rejected. This matters
because `Boolean("false") === true`, so a naive coercion would make a flag
impossible to turn off — `isAvailable` and `isArchived` both had that bug.

### 4.4 Some fields are required *conditionally*, decided per payment line

A money endpoint takes an **array of payment lines**, and the rules apply to
each line separately — one request can legally settle an invoice part by cheque
(needs `account`, needs `externalReference`) and part by store credit (must
have **neither**). See §7.

---

## 5. Enums

Copy these verbatim. They are `as const` arrays in the backend models; mirroring
them as TS unions client-side is the intended use.

```ts
// Product
type UnitOfMeasurement = "unit" | "kg" | "liter"

// SupplierInvoice — THREE INDEPENDENT AXES, never one dropdown
type SupplierInvoiceStatus   = "draft" | "submitted" | "approved" | "canceled"
type FulfillmentStatus       = "pending" | "partially-received" | "received" | "returned" | "canceled"
type SupplierPaymentStatus   = "paid" | "partially_paid" | "unpaid" | "overpaid"

// SupplierReturn — the goods axis and the money axis are separate
type SupplierReturnStatus    = "draft" | "shipped" | "delivered" | "completed" | "canceled"
type SupplierRefundStatus    = "not_applicable" | "pending" | "partially_received" | "received"
type CreditApplicationStatus = "not_applicable" | "unapplied" | "partially_applied" | "fully_applied"
type SupplierReturnReason    = "defective" | "wrong_item" | "excess_stock" | "other"
type SupplierRefundMethod    = "cash" | "bank_transfer" | "card" | "wallet" | "supplier_credit"
type CashRefundMethod        = Exclude<SupplierRefundMethod, "supplier_credit">

// DebitCreditNote
type NoteType               = "debit" | "credit"
type NoteCause              = "price_adjustment" | "short_close"
type NoteOrigin             = "supplier_issued" | "entry_error"
type NoteSettlementStatus   = "open" | "partially_settled" | "settled" | "refunded_in_cash" | "voided"

// StockAdjustment
type AdjustmentStatus = "draft" | "pending_approval" | "completed" | "canceled"
type AdjustmentType   = "increase" | "decrease" | "mixed"   // DERIVED, never sent
type AdjustmentReason = "shrinkage_lost" | "damaged" | "inventory_count" | "found" | "expired" | "other"

// FinancialTransaction
type TransactionType  = "income" | "expense" | "refund_in" | "refund_out"
type PaymentMethod    = "cash" | "card" | "wallet" | "bank_transfer" | "cheque"
                      | "supplier_credit" | "write_off"
type ClearingStatus   = "pending" | "cleared" | "failed" | "not_applicable"

const CASH_PAYMENT_METHODS      = ["cash","card","wallet","bank_transfer","cheque"] as const
const NON_CASH_PAYMENT_METHODS  = ["supplier_credit","write_off"] as const
const PROCESSOR_PAYMENT_METHODS = ["card","wallet"] as const   // may carry processorTransactionId
const INBOUND_TRANSACTION_TYPES = ["income","refund_in"] as const

// FinancialAccount
type FinancialAccountKind   = "cash_drawer" | "bank" | "processor_balance"
type AccountClearingSource  = "immediate" | "manual" | "webhook"

// StockLog (read-only; written by the server)
type StockChangeReason =
  | "service-sale" | "retail-sale" | "customer-return" | "sale-quantity-updated"
  | "service-deleted" | "product-sold-deleted" | "initial-stock" | "supplier-restock"
  | "supplier-return" | "supplier-return-cancellation" | "supplier-delete"
  | "invoice-canceled" | "stock-adjustment" | "manual-correction" | "cost-adjustment"
```

### Enum values you must NOT send

Derived server-side. Sending them is either ignored or rejected:

`adjustmentType`, `adjustmentNumber`, `returnNumber`, `noteNumber`,
`invoiceNumber`, `refundStatus`, `creditStatus`, `clearingStatus`,
`netCashAmount`, `isAvailable`, `archivedAt`, `supplier` on a return (taken
from the invoice), `weightedAverageCost`, `shippingAbsorbed`,
`inventoryValueAtShipment`, `billedUnitCostAtReturn`,
`inboundFreightPerUnitAtReturn`.

### `paymentMethod` names the TENDER, never a vendor

There is no `stripe`, `paymob`, `credit_card` or `instapay` value. The test for
a tender: *could the payer do this without knowing which company we bank with?*

- a card is `card` whether it was swiped or taken by Stripe
- PayPal / Vodafone Cash are `wallet` (an operator holds a balance)
- **InstaPay is `bank_transfer`**, not a wallet — it is a bank-to-bank rail and
  no balance is held
- *who moved* the money is the `account` the row names

---

## 6. Routes

19 routers, 125 route+method pairs. `:id` is always a 24-char hex ObjectId;
sending anything else is a 400 from the param validator.

### Catalogue

```
GET    POST            /products
DELETE                  /products/delete-multiple      { ids: string[] }
GET    PATCH  DELETE    /products/:id
GET    POST            /productBrands        GET PATCH DELETE /productBrands/:id
GET    POST            /productTypes         GET PATCH DELETE /productTypes/:id
GET    POST            /categories           GET PATCH DELETE /categories/:id
```

`POST` / `PATCH` on `/products` is **multipart/form-data** (images). A deletion
is refused with **409** if any document references the product — an invoice
line, return line, sold line, stock log, adjustment or note — or if stock is on
hand. Archive it instead: `PATCH /products/:id { isArchived: true }`. The bulk
route is all-or-nothing.

`isArchived` is **not** `isAvailable`. `isAvailable` is derived from
`stock > 0`; `isArchived` is the admin saying "stop offering this, keep its
history". The catalogue screen sends `?isArchived=false`.

### Cars

```
GET    POST            /cars                 GET PATCH DELETE /cars/:id
GET                     /cars/:carId/related
GET    POST            /carMakers            GET PATCH /carMakers/:id   (no DELETE)
GET    POST            /carModels            GET PATCH DELETE /carModels/:id
GET    POST            /carGenerations       GET PATCH DELETE /carGenerations/:id
```

### Workshop

```
GET    POST            /services             PATCH DELETE /services/:id
GET                     /services/stats
GET    POST            /serviceFees          GET PATCH DELETE /serviceFees/:id
GET    POST            /productSold          GET PATCH DELETE /productSold/:id
GET    POST            /serviceStatuses      PATCH DELETE /serviceStatuses/:id
```

Five `ServiceStatus` documents must exist at hardcoded `_id`s — the server
branches on those literal ids (`SERVICE_STATUS_DONE_ID` etc. in
`src/constants.ts`). Do not delete them.

A service is labour (`serviceFees`) plus parts (`productsSold`); totals are
recomputed server-side, so never post a `grandTotal`.

### Users / auth

```
POST   /users/signup          POST  /users/login        GET   /users/logout
POST   /users/forgotPassword  PATCH /users/resetPassword/:token
GET    /users/me              PATCH /users/updateMe     PATCH /users/updateMyPassword
DELETE /users/deleteMe
GET    /users                 GET /users/:id   PATCH /users/:id   DELETE /users/:id
```

### Suppliers

```
GET    POST            /suppliers            GET PATCH DELETE /suppliers/:id
POST                    /suppliers/reconcile          recompute ALL balances from source
POST                    /suppliers/:id/reconcile
```

Three cached balances, written only by the server:
`totalUnpaidInvoices`, `availableStoreCredit` (spendable now),
`pendingSupplierRefunds` (cash the supplier owes and is paying back).

### Supplier invoices

```
GET    POST            /supplierInvoices
GET    PATCH  DELETE    /supplierInvoices/:id
POST                    /supplierInvoices/:id/line-items          add a line  (preferred)
POST                    /supplierInvoices/:id/items               legacy; same schema
PATCH  DELETE           /supplierInvoices/:invoiceId/items/:itemId
PATCH                   /supplierInvoices/:invoiceId/:itemId/cost            raise a note
PATCH                   /supplierInvoices/:invoiceId/items/:itemId/short-close
PATCH                   /supplierInvoices/:invoiceId/items/:itemId/reopen-short-close
```

Note the **credit/debit note endpoints are on the money router**, not here:
`/financialTransactions/notes/:noteId/{pay,receive-refund,refund-method}`.
There is no `/supplierInvoices/notes/...`.

What a UI has to respect:

- **Three statuses, three controls.** Paperwork (`status`), goods
  (`fulfillmentStatus`), money (`paymentStatus`). The last two are derived —
  never send them.
- **Received quantities are rejected while `status` is draft / submitted /
  canceled.** Approve first.
- **An approved invoice's `grandTotal` never changes.** A post-approval cost
  correction is a note (`…/:itemId/cost`); returned goods are a
  `SupplierReturn`.
- **`…/cost` requires `correction`** (`"supplier_issued" | "entry_error"`) and
  has no default: the two are indistinguishable from the numbers. Expect a 400
  telling you to use `PATCH /items/:itemId` instead when the entry can still
  be amended.
- **A line is frozen once a note describes it, and once it is short-closed.**
  Expect 400s on cost and ordered-quantity edits; receiving goods is still
  allowed.
- `costPriceBeforeTax` **may be 0** — a free sample or warranty replacement.
  Negative is refused.
- `item.netLineTotal` **excludes freight**. For landed cost read
  `shippingAbsorbed` / `receivedLineValue`. `invoice.unallocatedShipping` is a
  virtual: freight that nothing will absorb.

### Supplier returns

```
GET    POST            /supplierReturns
GET    PATCH            /supplierReturns/:id        PATCH is DRAFT ONLY
PATCH                   /supplierReturns/:id/status
PATCH                   /supplierReturns/:id/write-off
```

- **No DELETE.** Cancel it: `PATCH /:id/status { returnStatus: "canceled" }`.
  A return carries `RET-<year>-NNNN` from the moment it is drafted, and a gap
  in that sequence is what an audit asks about. Cancelling a draft moves no
  stock.
- **Do not send `supplier`** — taken from the invoice.
- `product` and `invoiceItemId` must agree: the line must name the product that
  invoice line billed.
- `draft → shipped → delivered → completed → (canceled)`. `completed` is the
  recognition point, not a lock; what locks it is money having *moved*.
  **Back to `draft` is never allowed.**
- Exactly one money tracker per return: `supplier_credit` uses
  `creditApplied` / `creditStatus`; a cash-like `refundMethod` uses
  `refundAmountReceived` / `refundStatus`. The other reads `not_applicable`.
- `unitRefundAmount` has a **soft cap** at what the supplier billed. Above it,
  the line must carry `overRefundReason`; expect a 400 naming both figures.
  Send it **only** when it is needed — on a normal line it is refused.
- Two independent restocking fees: `items[].lineRestockingFee` (already inside
  that line's refund) and `totalRestockingFees` (a charge on the whole return).
  `totalRestockingFees` is **not** the sum of the line fees.
- `write-off` requires `completed` and a cash-like method.

### Stock adjustments

```
GET    POST            /stockAdjustments           status picks draft or straight to approval
GET    PATCH            /stockAdjustments/:id       edit; also UN-SUBMITS it
PATCH                   /stockAdjustments/:id/submit
PATCH                   /stockAdjustments/:id/approve
PATCH                   /stockAdjustments/:id/cancel      cancellationReason REQUIRED
POST                    /stockAdjustments/:id/reverse     body: { reversalReason }
```

- **No DELETE, no edit after approval.** A wrong completed adjustment is
  corrected by `POST /:id/reverse`, never by a hand-keyed opposite document.
- `items[].quantity` is **signed**, and one document may carry both
  directions — a real count produces variances both ways. `adjustmentType`
  (`increase`/`decrease`/`mixed`) is derived from the signs.
- `reason` lives on the **line**, with the document-level one as a default.
- An **increase into a product with no cost basis** (`weightedAverageCost: 0`)
  requires a `unitCost`. Supplying one where a real WAC exists is **rejected**,
  not ignored.
- Quantities must fit `Product.unitOfMeasurement`: 2.5 litres is fine, 2.5
  brake pads is a 400.
- `PATCH` merges `items` by `_id`; a line with no `_id` is new; removal is
  `removeItemIds`. Emptying the line-up is refused — cancel instead.
- A reversal is created at `pending_approval` and **cannot be edited or
  re-submitted**; it carries the original's unit costs on purpose.
- `approve` requires `pending_approval`. Self-approval is allowed and is
  reported through the `selfApproved` virtual.

### Money

See §7.

```
PATCH  /financialTransactions/invoices/:invoiceId/pay
PATCH  /financialTransactions/invoices/:invoiceId/write-off
PATCH  /financialTransactions/returns/:id/receive-refund
PATCH  /financialTransactions/notes/:noteId/pay
PATCH  /financialTransactions/notes/:noteId/receive-refund
PATCH  /financialTransactions/notes/:noteId/refund-method
PATCH  /financialTransactions/services/:id/payments
PATCH  /financialTransactions/services/:id/refunds
POST   /financialTransactions/:transactionId/reverse
PATCH  /financialTransactions/:transactionId/clear
PATCH  /financialTransactions/:transactionId/bounce
GET    /financialTransactions            GET /financialTransactions/:id
GET    /financialTransactions/summary

GET    POST            /financialAccounts
GET    PATCH            /financialAccounts/:id
PATCH                   /financialAccounts/:id/close
```

---

## 7. Money, in detail

### Before any money form works: seed accounts

`account` is **required wherever cash moves**, so every payment form returns
400 until at least one `FinancialAccount` exists.

```jsonc
POST /financialAccounts
{ "name": "Front till",         "kind": "cash_drawer",       "clearingSource": "immediate" }
{ "name": "CIB current",        "kind": "bank",              "clearingSource": "immediate",
  "externalIdentifier": "****4417" }
{ "name": "Paymob balance",     "kind": "processor_balance",  "clearingSource": "manual" }
```

`kind` and `clearingSource` are **required with no default** — the server will
not guess where money rests or who will confirm it arrived.

Or run the seed script, which does the same three POSTs idempotently:

```bash
# from backend/ — edit the ACCOUNTS list at the top of the file first
npx ts-node --transpile-only src/scripts/seedFinancialAccounts.ts --dry-run
npx ts-node --transpile-only src/scripts/seedFinancialAccounts.ts
```

It matches on `name` and **skips** an account that already exists rather than
editing it: an account in use has ledger rows pointing at it, and changing its
`kind` or `clearingSource` underneath them changes how every one of those rows
reconciles.

> Seed providers as **`manual`**, not `webhook`. Nothing can move a `webhook`
> account's rows off `pending` yet, so its takings would be invisible to every
> cash report.

An account's **balance is never stored** — it is the sum of the rows naming it.
Read it from `GET /financialTransactions/summary`. There is **no DELETE**; use
`PATCH /:id/close`, which refuses while any payment against it is still
`pending`.

### A payment line

Every money endpoint takes payment lines. Per line:

| field | rule |
|---|---|
| `amount` | required, `> 0`. The figure that **settles the document** — never net of fees |
| `paymentMethod` | required. On `invoices/:id/pay` the allowed set is the five cash tenders **plus `supplier_credit`** — `write_off` is **not** accepted there, it has its own endpoint (`invoices/:invoiceId/write-off`) |
| `account` | **required** for a cash-moving tender; **refused** on `supplier_credit` / `write_off` |
| `externalReference` | **required for `cheque`**. Optional for `bank_transfer`. The cheque number / bank reference |
| `processorTransactionId` | **only** on `card` / `wallet`. Unique — it is the idempotency key. Send `undefined`, never `""` or `null` |
| `settlementFee` | optional. The fee **we** bore. Refused on the two non-cash methods |
| `transactionDate` | optional, defaults to now. The **value date** |

**`account` must suit the tender:**

```
cash           → cash_drawer
cheque         → bank
bank_transfer  → bank
card           → bank | processor_balance
wallet         → bank | processor_balance
```

A mismatch is a 400 naming the account and both kinds. Enforce the same pairing
in the UI so the account picker only offers valid accounts.

**`transactionDate` cannot be in the future** (60s of clock slack) and not
before the year 2000. A date-only string is fine.

**`settlementFee` is not a customer surcharge.** If you bill the processing
cost on to the customer, that is money they owe: add it to the service ticket
as a `serviceFee` line. Putting it in `settlementFee` settles the ticket for
less than they handed over.

### Clearing — recorded is not settled

A row is written when the money moves **commercially**, not when the bank
catches up. A cheque handed over discharges the obligation, so it is recorded
immediately — with `clearingStatus: "pending"`.

```
pending         recorded, not money yet
cleared         the bank has it; counts as cash
failed          it did not settle; the row is also REVERSED
not_applicable  no bank was involved (supplier_credit / write_off)
```

`clearingStatus` is **derived** from the tender and the account's
`clearingSource` — never send it. A cheque is always `pending`. A card is
`cleared` into an `immediate` account and `pending` into a `manual` one.

```
PATCH /:transactionId/clear    the bank has it      — requires `pending`, body takes nothing
PATCH /:transactionId/bounce   it was returned      — requires `pending`
```

A **bounce is a reversal**, not a status flip: it writes the mirror row and
walks back everything the original moved, in one transaction. A bounced cheque
therefore reopens the invoice it settled.

### Correcting a mistake

**The ledger is append-only.** No update, no delete. To fix anything:

```
POST /financialTransactions/:transactionId/reverse   { reversalReason, transactionDate? }
```

`:transactionId` is the **ledger row's own `_id`**, not a processor's id. It
writes a mirror row (opposite type, same amount, linked by `reversalOf`) and
stamps the original so it cannot be reversed twice. Reversing a reversal is
refused. To fix an amount: reverse, then re-record.

**The mirror takes its own `transactionDate`** and never copies the original's
— a cheque written on the 1st and returned on the 12th un-pays the invoice on
the 12th.

### `GET /financialTransactions/summary?from=&to=`

```jsonc
{
  "status": "success",
  "data": {
    "period": { "from": "…", "to": "…" },
    "cash": {                       // the PERIOD, cleared rows only
      "in": 12400, "out": 9050, "net": 3350, "settlementFees": 143.5,
      "byType": { "income": { "count": 0, "settled": 0, "cash": 0 }, "expense": {…},
                  "refund_in": {…}, "refund_out": {…} }
    },
    "accounts": [                   // ALL TIME — a balance, not a movement
      { "account": "…", "name": "Front till", "kind": "cash_drawer",
        "currency": "EGP", "clearingSource": "immediate", "isActive": true,
        "clearedBalance": 1840, "movements": 37, "feesBorne": 0 }
    ],
    "outstanding": {                // ALL TIME — the bank-reconciliation line
      "count": 3, "in": 0, "out": 5300, "net": -5300,
      "rows": [ { "paymentMethod": "cheque", "externalReference": "004412",
                  "transactionDate": "…", "account": { "name": "…", "kind": "bank" },
                  "isReversal": false } ]
    },
    "nonCash": { "supplier_credit": { "count": 2, "total": 300 },
                 "write_off":      { "count": 0, "total": 0 } }
  }
}
```

- Both bounds are optional; the default period is the **current calendar
  month**. `to` is **inclusive to the end of its day**.
- `accounts` and `outstanding` **ignore the period on purpose**. "How much is in
  the till" is not a question about November. Do not add a date filter to them
  in the UI.
- `clearedBalance + outstanding.net` = what the bank statement will eventually
  read.
- Reversals net themselves out; no client-side handling needed.

### Store credit

Creating store credit writes **no** ledger row — the return or credit note *is*
the record. Spending it writes an `expense` row with
`paymentMethod: "supplier_credit"` and `appliedCreditDocumentType`/`Id` naming
the one document drawn from. `supplier_credit` and `write_off` rows **move no
cash**, so never add them into a cash total.

---

## 8. Documents that cannot be deleted

```
FinancialTransaction   → POST /:transactionId/reverse
SupplierReturn         → PATCH /:id/status { returnStatus: "canceled" }
StockAdjustment        → PATCH /:id/cancel  (open)   POST /:id/reverse (completed)
FinancialAccount       → PATCH /:id/close
DebitCreditNote        → voided by reopening the short-close that raised it
Product (if referenced) → PATCH /:id { isArchived: true }
```

A UI should not show a delete button for these at all. The reason is the same
in every case: the numbers would survive and lose the name of what they were
about, and a gap in a numbered sequence is what an audit asks about.

---

## 9. Known gaps in the API

Not bugs — things that simply do not exist yet, so do not design a screen
around them:

- **`GET /services/:id` does not exist.** The router has `PATCH` and `DELETE`
  on `/:id` but no read-one, so a service detail page has to pull the row out
  of `GET /services?_id=<id>` or ask for the route to be added.
- **`DELETE /carMakers/:id` does not exist** (every other catalogue resource
  has one).
- **No webhook handler.** A `FinancialAccount` with
  `clearingSource: "webhook"` produces `pending` rows that nothing can move,
  so seed providers as `manual`.
- **No payout entity.** A provider settles many charges as one bank deposit;
  clearing is per row, so an admin ticks each one. Reconciling a payout is
  therefore manual.
- **No general ledger / P&L.** `FinancialTransaction` is a *settlement* log,
  one row per settlement of a document with a counterparty. A stock adjustment
  writes **no** ledger row at all — shrinkage for a period is the sum of
  `totalValueChange` on its `StockLog` rows.
- **Rate limiting and `express-mongo-sanitize` are imported but commented
  out** in `app.ts`.

## 10. A worked flow

Buying stock and paying for it:

```
1  POST  /suppliers                                      → supplierId
2  POST  /financialAccounts                              → accountId   (once, ever)
3  POST  /supplierInvoices          { supplierId, items[], shippingAndFees, status }
        NOTE the field is `supplierId`, not `supplier`
4  PATCH /supplierInvoices/:id      { status: "approved" }        now goods may be received
5  PATCH /supplierInvoices/:invoiceId/items/:itemId   { receivedQuantity: 10 }
        → stock goes up, WAC recomputed, a StockLog row is written
6  PATCH /financialTransactions/invoices/:invoiceId/pay
        { payments: [ { amount: 1000, paymentMethod: "cheque",
                        account: "<bank id>", externalReference: "004412",
                        transactionDate: "2026-11-24" } ] }
        → paymentStatus moves, supplier balance updates, clearingStatus = "pending"
7  PATCH /financialTransactions/:transactionId/clear    when it appears on the statement
```

Sending some of it back:

```
1  POST  /supplierReturns   { originalInvoice, refundMethod,
                              items: [ { invoiceItemId, product, quantity,
                                         unitRefundAmount, reason } ] }
        → no `supplier`; the invoice names them
2  PATCH /supplierReturns/:id/status { returnStatus: "shipped" }     stock leaves at WAC
3  PATCH /supplierReturns/:id/status { returnStatus: "completed" }   the claim is accepted
4  PATCH /financialTransactions/returns/:id/receive-refund
        { amount, paymentMethod, account }
```
