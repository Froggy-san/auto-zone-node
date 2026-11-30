# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with
code in this repository.

## Scope

This directory is the **frontend** of the `auto-zone-node` repo (the git root is
one level up and also contains `backend/`). It is a React 19 + Vite 7 +
TypeScript SPA: a storefront for an auto-parts shop and an admin dashboard for
the garage ERP behind it.

**The API it talks to is documented in [../backend/API.md](../backend/API.md).
Read that before writing any data-fetching code.** It is the contract — the
response envelopes, the query syntax, the conditionally-required fields, the
enums to mirror, and four rules that corrupt data silently if you get them
wrong. The backend's own reasoning lives in
[../backend/CLAUDE.md](../backend/CLAUDE.md); you rarely need it, but it is
where to look when a rule in API.md seems arbitrary.

## Commands

```bash
npm run dev        # vite dev server
npm run build      # tsc -b && vite build
npm run typecheck  # tsc --noEmit        <- run this after any change
npm run lint       # eslint .
npm run format     # prettier --write "**/*.{ts,tsx}"
```

There is no test setup. `npm run typecheck` and `npm run lint` are the only
automated checks, so run both before claiming a change is done.

### Environment

`.env` at the frontend root. The only key that matters:

```
VITE_API_URL=http://localhost:3000      # NO trailing slash, NO /api/v1
```

Every API module appends `/api/v1/...` itself. Vite only exposes variables
prefixed `VITE_`, and they are read as `import.meta.env.VITE_API_URL`.

`VITE_API_URL`'s origin must match the backend's `FRONTEND_URL` the other way
round, or the browser silently drops the auth cookie.

## Stack

| | |
|---|---|
| React 19, Vite 7, TypeScript 5.9 | `@/` is aliased to `src/` |
| **react-router 7** | `react-router`, not `react-router-dom` — import from `"react-router"` |
| **@tanstack/react-query 5** | all server state |
| **Redux Toolkit + react-redux** | client-only state (cart, UI) — not server data |
| **Tailwind 4** | via `@tailwindcss/vite`; theme in `src/index.css`, not a JS config |
| **shadcn/ui + radix-ui** | primitives in `src/components/ui/` |
| react-hook-form + zod 4 + `@hookform/resolvers` | all forms |
| sonner | toasts |
| MUI (`@mui/joy`, `@mui/material`) | present and used in places — prefer shadcn for new work |
| lucide-react, react-icons, @hugeicons/react | three icon sets are already in use |

## Architecture

### The layers

```
src/services/<domain>Api.ts     the HTTP call. One function per endpoint.
src/features/<domain>/use*.ts   a React Query hook wrapping it.
src/features/<domain>/*.tsx     the forms and panels for that domain.
src/pages/                      route components; compose features.
src/components/                 shared, domain-agnostic UI (ui/ = shadcn).
src/types/                      the shapes the API returns.
src/schemas/                    zod schemas for forms.
```

A new domain means a new `src/services/<domain>Api.ts` plus a
`src/features/<domain>/` folder of hooks — follow
[src/services/productApi.ts](src/services/productApi.ts) and
[src/features/products/](src/features/products/) as the reference pair.

### The API call convention

`fetch`, not axios — axios is in `package.json` but the live modules use
`fetch`. Keep to `fetch` unless you are converting the whole layer.

```ts
import qs from "qs"

const BASE_URL = import.meta.env.VITE_API_URL

export async function getThings(filters?: Record<string, any>) {
  const queryString = qs.stringify(filters || {}, {
    arrayFormat: "indices",
    skipNulls: true,
    encode: true,
  })

  const res = await fetch(`${BASE_URL}/api/v1/things?${queryString}`, {
    headers: { "Content-Type": "application/json" },
    credentials: "include",          // REQUIRED — see below
  })

  if (!res.ok) {
    const error = await res.json()
    throw new Error(error.message || "Failed to get things")
  }

  const body = await res.json()
  return body.data                   // { data: Thing[], pagination }
}
```

**`credentials: "include"` on every single call.** The JWT lives in an
httpOnly cookie named `autoZoneToken`; there is no token in JS to attach by
hand. Omit it and you get a 401 on almost every route. For a multipart upload,
drop the `Content-Type` header and let the browser set the boundary — but keep
`credentials`.

**Unwrap `body.data`, then read `.data` for the rows.** The list envelope is
`{ status, data: { data: [...], pagination } }`, so `body.data` is
`{ data, pagination }`.

> ### A live bug to fix when you touch it
> [src/services/productApi.ts](src/services/productApi.ts) types its return as
> `{ products, pagination }` and
> [src/features/products/useProducts.ts](src/features/products/useProducts.ts)
> reads `data?.products || []`. **The envelope has no `products` key** — the
> rows are at `data.data` — so that expression can only ever be `[]`. The type
> annotation is what hid it: it promises a key the server never sends. Fix the
> annotation to `{ data: Product[]; pagination }` and read `data?.data`.
> This is the exact class of mistake API.md §2 exists to prevent, so check for
> it in any module you touch.

### Query keys

`[domain, filters]`, with the filters object built in a `useMemo` and stripped
of `undefined` / `""` / `null` before it becomes part of the key — otherwise
two identical requests get two cache entries. `useProducts` also prefetches the
next and previous page off `pagination.totalPages`; copy that where a list is
paged.

Invalidate on the domain key after a mutation:
`queryClient.invalidateQueries({ queryKey: ["products"] })`.

### Filters

Build the Mongo-ish filter object and let `qs` serialise it. Both forms the
backend accepts work — `{ price: { gte: 100 } }` and `{ price: { $gte: 100 } }`
— and the existing code uses the `$` form. **Stay consistent with whatever the
module already does.**

```ts
const filters = { page, limit, isArchived: false, listPrice: { $gte: 100 } }
```

Two limits from API.md worth repeating because they fail silently:

- **Arrays cap at 200.** A longer `$in` list reaches Mongo as an object keyed by
  index and matches nothing — an empty list with no error. Chunk long id lists.
- **Virtuals are not filterable.** `selfApproved`, `isReversal`,
  `unallocatedShipping`, `costingVariance`, `realReturnCost` and friends come
  back in responses but cannot be query params. Filter client-side or ask for
  an aggregation endpoint. `netCashAmount` is the exception — it is stored.

### Forms

react-hook-form + a zod schema in `src/schemas/`, wired with `zodResolver`.
Mirror the backend enums as TS unions from API.md §5 rather than retyping
string literals inline.

**On a PATCH, submit dirty fields only.** The backend reads
`req.body.x ?? stored.x`, so sending `0`, `""` or `null` *sets* that value and
silently wipes what was stored. Use `formState.dirtyFields`, never
`getValues()` wholesale.

**An array of sub-documents in a PATCH body is a partial list** merged by each
sub-document's own `_id`. Send only the lines you changed, always with their
`_id`. A line you omit is kept, not deleted. See API.md §4.1 — this one
corrupts data with no error at all.

**Send real booleans or the strings `"true"` / `"false"`.** `1` / `0` / `"on"`
are rejected. A checkbox in a multipart form must be normalised before it is
sent.

### Errors

The envelope is `{ status: "fail", message }` and `message` is written to be
shown to the admin verbatim — it names the product, the document number and
both figures where a comparison failed. **Surface it; do not replace it with a
generic string.** `toast.error(err.message)` is the house style.

Expect **deliberate** 400s on the ERP screens. They are the backend refusing a
state transition, not bugs: editing a short-closed invoice line, stepping a
return back after money moved, approving an adjustment that is not
`pending_approval`, paying with a tender the chosen account cannot hold.
Design the screens to show the message and keep the form filled in.

## Conventions and traps

- **Prettier is configured and `semi: false`** — no semicolons, double quotes,
  2-space indent, 80 columns, `trailingComma: "es5"`, `endOfLine: "lf"`. The
  backend uses semicolons; this directory does not. Run `npm run format`.
- `prettier-plugin-tailwindcss` sorts class names, with `cn` and `cva` treated
  as class functions. Do not hand-sort.
- **`src/lib/actions/` is legacy Next.js code.** Those files are full of
  `"use server"`, `revalidatePath`, `next/headers` and Supabase calls, mostly
  commented out — this project is not Next.js and does not use Supabase. Some
  are still imported by components in `src/components/`. Treat the folder as
  parked: do not add to it, and when you touch a component that imports from it,
  move the call into `src/services/<domain>Api.ts` instead. **Check whether the
  code you are reading is live or parked** before working from it.
- `src/lib/queries/`, `src/lib/services/`, `src/lib/store/`,
  `src/lib/providers/` are the live shared layer. `src/services/*Api.ts` is the
  live HTTP layer. When both exist for one domain, the `src/services/` one wins.
- Three icon libraries are installed. Match whatever the file already uses
  rather than introducing a fourth.
- MUI and shadcn both appear. New work should use shadcn + Tailwind; do not
  convert existing MUI screens unless asked.
- `src/components/stripe/` exists, and the backend **has no Stripe
  integration** — `paymentMethod` names a tender (`card`, `wallet`, …), never a
  provider. Do not wire a payment form to Stripe expecting the API to accept
  it; see API.md §7.
- Images are served from the backend at `/uploads/...`, so build those URLs
  from `VITE_API_URL`, not from the Vite origin.
- `import.meta.env` values are **strings**. `import.meta.env.VITE_X === "true"`,
  never a truthiness check.

## The ERP screens that do not exist yet

`src/features/` covers `auth`, `cars`, `carMakers`, `categories`,
`productBrands`, `productTypes`, `products`, `services`, `users`, `dashboard`.

There is **no frontend at all** for the domains the backend spent most of its
effort on:

```
suppliers              balances, reconcile
supplierInvoices       the three status axes, receiving, freight, notes,
                       short-close
supplierReturns        the draft→completed flow, the two money trackers
stockAdjustments       draft→approval→completed, reversal
financialTransactions  payments, clearing, reversal, the cash report
financialAccounts      must be seeded before ANY money form works
```

Start with **`financialAccounts`** regardless of what else is planned: `account`
is required on every cash-moving payment line, so every other money screen
returns 400 until accounts exist. It is also the simplest — a list, a create
form, and a close button.

Then read API.md §6 for the domain you are building. The ERP flows are
stateful and the backend enforces the order; a screen that offers a button the
backend will refuse is worse than one that hides it.
