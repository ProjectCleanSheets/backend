# CleanSheets — Backend Integration Guide (for the iOS app)

**Audience:** the iOS/SwiftUI app and any coding agents working in the Xcode
project. This is the contract between the app and the CleanSheets backend.

**Source of truth for field-level shapes:** [`openapi.json`](openapi.json)
(rendered at `/api/docs`). This guide covers what OpenAPI *can't* express — the
auth model, the multi-step OAuth flows, deep links, error semantics, and product
rules. When the two disagree, `openapi.json` wins for request/response shapes;
this guide wins for *how the flows fit together*.

**How to keep this accurate:** the backend keeps `openapi.json` in sync with the
API on every change. Copy `openapi.json` into the iOS repo and, whenever the
backend contract changes, re-copy it and regenerate the client (below). Do not
hand-transcribe field shapes into Swift — generate or read them from the spec.

---

## 1. Recommended data bridge: generate a Swift client

Use Apple's official **[swift-openapi-generator](https://github.com/apple/swift-openapi-generator)**
(a SwiftPM build plugin) with `openapi.json` as input. It emits type-safe Swift
request/response types and a client, so the app's models can never silently drift
from the backend.

Packages to add:
- `apple/swift-openapi-generator` (build plugin)
- `apple/swift-openapi-runtime`
- `apple/swift-openapi-urlsession` (URLSession transport)

Wiring:
1. Drop a copy of `openapi.json` into the app target and register the generator
   build plugin against it.
2. Provide the base URL (see §3) and an auth middleware that injects the
   `Authorization: Bearer <accessToken>` header on every request, and that
   refreshes the session on 401 (see §4).
3. Regenerate whenever you re-copy `openapi.json`.

A hand-written `URLSession` layer is fine too — if so, treat §6 (endpoint index)
plus `openapi.json` as the reference and still centralize the Bearer header and
the `{ code, message }` error decoding.

---

## 2. Mental model

- The backend is the **only** thing that talks to Google Sheets, Enable Banking
  (PSD2 bank data), and Supabase. The app never holds Google/bank tokens and
  never sends spreadsheet cell references — all sheet navigation happens
  server-side.
- The app's job: authenticate the user, drive the two consent flows, and call
  JSON endpoints to read/write budget data.
- Identity is **server-derived from the bearer token on every request**. The app
  never sends a user id in a body or query; there is no "user id" parameter
  anywhere. Whatever account the bearer token proves is the account acted on.
- The bearer token is a **backend session token**, not the Google/Apple identity
  token — the app exchanges the latter for the former once, at sign-in (§4).

---

## 3. Environments

| | Base URL | Backend DB |
|---|---|---|
| **Development** | `http://localhost:3000` (run `vercel dev` in the backend repo) | dev Supabase (`cleansheets-dev`) |
| **Production** | `https://backend-beryl-phi-32.vercel.app` | prod Supabase |

Build and test the app against **dev** (`vercel dev`). Point at the prod URL only
when shipping. Make the base URL a build configuration value, not a hardcoded
constant.

---

## 4. Authentication

The app signs in **once** and then holds a **backend-issued token pair**. A
provider identity token (Google/Apple) goes to exactly one endpoint — the
exchange — and nowhere else.

**Why:** an Apple identity token expires in ~10 minutes and **cannot be refreshed
on-device**. Sending it on every request would log Sign-in-with-Apple users out
constantly. The backend verifies it once and issues its own tokens, so the app has
a single refresh path for both providers.

### 4.1 Sign in — exchange the identity token

After native Google Sign-In or Sign in with Apple:

```
POST /api/auth/session
Authorization: Bearer <identity_token>     ← Google ID token or Apple identity token
```

→ `{ accessToken, refreshToken, expiresIn, userId, provider }`

- **`accessToken`** — send as `Authorization: Bearer <accessToken>` on **every**
  other endpoint. Valid `expiresIn` seconds (3600 = 1 h).
- **`refreshToken`** — store in the **keychain**, never `UserDefaults`. Valid ~60
  days, and **single-use** (see §4.2).
- The first sign-in for a new identity provisions the user row — there is no
  separate "register" call.
- `POST /api/auth/google` is still the "who am I / what's my setup state" call
  (`userId`, `provider`, `hasConfig`, `hasSheetsAccess`) — call it after sign-in
  to learn what onboarding steps remain. It now takes the **access token**, like
  everything else.

### 4.2 Refresh — before the access token expires

```
POST /api/auth/session/refresh             ← no Authorization header
{ "refreshToken": "<stored refresh token>" }
```

→ `{ accessToken, refreshToken, expiresIn }`

**Both tokens are new — overwrite the stored pair.** The token you presented is
consumed by the call (rotation), so:
- persist the response *before* firing further requests, and
- serialize refreshes: at most one in flight, with other requests queued behind
  it. Two parallel refreshes with the same token means one of them fails and the
  session is lost.

Refresh pre-emptively (when the access token is nearly expired) and most 401s
never happen.

### 4.3 Reacting to 401

| Where | Code | What it means / do |
|---|---|---|
| any normal endpoint | `GOOGLE_TOKEN_EXPIRED` | Access token missing/expired → refresh (§4.2), retry the request once. |
| `POST /api/auth/session/refresh` | `SESSION_EXPIRED` | Session is over (unknown, expired, already-used token, or the account was deleted) → run native sign-in and exchange again (§4.1). |
| `POST /api/auth/session` | `GOOGLE_TOKEN_EXPIRED` | The identity token itself was rejected → re-run native sign-in. |

> **`GOOGLE_TOKEN_EXPIRED` on the exchange does not mean "expired".** It is the
> catch-all for *"we could not verify this identity token"*, and the underlying
> reason is deliberately not leaked to the client. If sign-in from a client fails
> here **every single time** — rather than intermittently, as a real expiry would
> — the cause is almost certainly an **audience mismatch**: the token's `aud` is
> whichever OAuth client minted it, and the backend accepts only its configured
> set (the web client plus, for the app, the iOS client). A new client — Android,
> a second iOS target, a staging build — must be added backend-side or it fails
> exactly this way. Do not chase the network or token lifetimes first; decode the
> token and compare `aud`. (Backend task 21 / ledger CR-04.)

Deleting the account (`DELETE /api/user/account`) invalidates every device's
refresh token immediately; the current access token keeps verifying until it
expires but has no data left to reach. Sign out locally right after.

**Important:** the login identity (Google or Apple) is decoupled from the Google
account that owns the spreadsheet. An Apple-login user still connects a Google
account for Sheets access via the flow in §5.2. "Signed in" and "has Sheets
access" are independent states — check `hasSheetsAccess`/`hasConfig`.

---

## 5. The two consent flows (the part that's easy to get wrong)

Both external consents (bank + Google Sheets) use the **same two-step pattern**:
a browser consent, then an authenticated `finalize`. This exists for security: the
browser callback can't be trusted to attach a credential to an account, so it
parks the result behind a one-time, short-lived (~2 min), single-use `handle`,
and the app finalizes it under its own verified auth. **Only the account that
started the flow can finalize it.**

Use `ASWebAuthenticationSession` for the browser step, with callback scheme
`cleansheets`.

### 5.1 Bank connection (Enable Banking / PSD2)

1. `GET /api/auth/bank` (Bearer). In production also pass `?bank=<name>&country=<ISO2>`
   (e.g. `country=DK`); in sandbox it defaults to the Mock ASPSP. → `{ "url": "…" }`
2. Open `url` in `ASWebAuthenticationSession`.
3. On success the browser redirects to the deep link:
   `cleansheets://oauth/bank?status=success&handle=<handle>`
   (denial → `cleansheets://oauth/bank?status=denied`).
4. `POST /api/auth/bank/finalize` (Bearer) with `{ "handle": "<handle>" }`.
   → `{ "status": "connected", "expiresAt": "<ISO8601>" }`

Then check the consent's **stored expiry** anytime with
`GET /api/auth/bank/status` →
`{ status: "healthy" | "expiring" | "expired", expiresAt, renewAvailable, bank }`.
`bank` is `{ name, country }` of the bank last connected (or null): Renew passes it as
`?bank=&country=`, so it reaches the right bank after a reinstall or on another phone.

⚠️ **`healthy` describes a date, not a working connection.** This endpoint reads
`bank_token_expiry` and does date arithmetic; Enable Banking is never asked
anything. A consent can be well inside its window and completely unusable — the
account behind it closed or replaced — and this will still say `healthy`.
Observed on a real account for twelve days (ledger CR-09). Checking the session
does not help: it reports `AUTHORIZED` with the account listed, and only a fetch
reveals the failure.

**`GET /api/transactions` is the only call that uses the bank, so it is the only
evidence of real health.** A failure there should outrank this status in the UI.

`renewAvailable` is **advisory, not enforced** — `GET /api/auth/bank` never
consults it. Offer the (re)connect affordance when it is true (`expiring` within
14 days, or already `expired`) **and also whenever a fetch has actually failed**,
since a consent pointing at a dead account cannot expire its way into being
repairable. Enable Banking issues no refresh token — an expired consent can only
be fixed by re-running this flow.

### 5.2 Google Sheets connection

1. `GET /api/auth/google?action=start` (Bearer). → `{ "url": "…" }`
2. Open `url` in `ASWebAuthenticationSession`.
3. On success: `cleansheets://oauth/google?status=success&handle=<handle>`
   (denial → `?status=denied`).
4. `POST /api/auth/google/finalize` (Bearer) with `{ "handle": "<handle>" }`.
   → `{ "status": "connected" }`

After this, `hasSheetsAccess` (from `POST /api/auth/google`) becomes true and the
sheet endpoints in §6 work.

**Scopes** (task 22): the consent asks for `spreadsheets` *and*
`drive.metadata.readonly`. The Drive scope is what makes `GET /api/sheet/list`
possible — `spreadsheets` can read and write a sheet whose id you already have,
but cannot enumerate a Drive to find one. It reads names and ids only, never a
document's contents.

**A grant cannot gain a scope after the fact.** A refresh token stored before the
Drive scope existed keeps working for every other sheet endpoint, but
`GET /api/sheet/list` answers **`401 GOOGLE_TOKEN_EXPIRED`** for it. That is not
an expired session: it means *re-run this flow*, and the UI should offer
reconnect rather than an error state. The same 401 covers a revoked grant and a
user who never connected Google at all — one user action fixes all three.

### finalize failure cases (both flows)

`finalize` maps to distinct statuses the app should handle:
- **404** (`INVALID_REQUEST`) — unknown/already-used handle → restart the flow.
- **400** (`INVALID_REQUEST`) — handle expired (older than ~2 min) → restart.
- **403** (`INVALID_REQUEST`) — the handle belongs to a different account →
  restart under the correct account.

---

## 6. Endpoint index

Paths, payloads, and response schemas are defined in `openapi.json`; this is the
map. All require `Authorization: Bearer <accessToken>` except the two session
endpoints (§4).

**Session**
- `POST /api/auth/session` — sign in: identity token → token pair (§4.1).
- `POST /api/auth/session/refresh` — refresh token → new pair (§4.2). No Bearer.

**Auth / onboarding**
- `POST /api/auth/google` — setup state (`hasConfig`, `hasSheetsAccess`).
- `GET  /api/auth/google?action=start` → Google Sheets consent URL.
- `POST /api/auth/google/finalize` — finalize Sheets consent (§5.2).
- `GET  /api/auth/bank/banks?country=DK` → `{ banks: [{ name, country, logo }] }`, by name,
  for the bank picker, in Danish name order; may be empty (a test profile gets a fixed list
  of mock banks).
- `GET  /api/auth/bank?bank=<name>&country=<CC>` → bank consent URL for the picked bank.
- `POST /api/auth/bank/finalize` — finalize bank consent (§5.1).
- `GET  /api/auth/bank/status` — bank consent health.

**Config**
- `GET  /api/user/config` — current `{ currency, suggestedCurrency, sheetId, columnMapping }`
  (each null until set; `suggestedCurrency` is the bank account's while `currency` is null).
- `POST /api/user/config` — set `currency` (three letters, e.g. `DKK`; onboarding sets it),
  `sheetId` and/or `columnMapping` (the sheet fields go with the sheet in phase 7).

**Sheet data**
- `GET  /api/sheet/list` — the connected Google account's spreadsheets
  (`{ account, sheets: [{ id, name, modifiedTime }] }`, newest first) for the
  onboarding sheet picker. Needs the Drive scope — see §5.2.
- `GET  /api/sheet/structure` — tabs + detected category rows for the sheet.
- `GET  /api/sheet/budget` — budget overview (per-section Budget/Actual + totals).
- `POST /api/sheet/category` — create a new category row in a section (`tab?` for another month).
- `PATCH /api/sheet/category` — rename a category `{ tab?, section, name, newName }`.
- `DELETE /api/sheet/category` — remove a category `{ tab?, section, name, confirm? }`;
  a non-zero Actual needs `confirm: true` (ask the user first). POST/DELETE take `dryRun`.
- `POST /api/sheet/budget` — set a budget `{ tab?, section, category, budget }`, or
  move budget `{ tab?, from, to, amount }` (one write). Undo a move by sending its `undo`.
- `POST /api/sheet/month` — start a new month tab from the latest one. Body
  `{ month?, dryRun?, approve?: [cell] }`. Always send `dryRun: true` first and
  show its summary; send the cells of the `proposals` the user approved in `approve`.

**Budget API (our own database; replaces the sheet endpoints)**

Test world only until the real-bank trial: elsewhere these answer 404. Months are given
as their first day (`2027-01-01`). Amounts are numbers or decimal strings with at most
two decimals; money out is negative. Each write answers with the fresh list (filings
answer 204).

- `GET  /api/months` — every month (oldest first) with carry-in, income, spent per
  section, leftover, budgeted, unconfirmed budgets, `available` (the pot still to
  distribute) and its own queue count; plus `nextMonth` and `canStartNext` (show
  "Start <month>" when true),
  `unfiled` (all unfiled) and `stillReserved` (booked − available at the bank; null
  until known). Both are as of the last bank fetch; for an account the bank was never
  fetched for, this GET fetches it once first, so they are there before the Queue
  loads. The budget screen explains any gap between leftover and the
  bank as "still in the queue" plus "still reserved".
- `POST /api/months` `{ month, opening? }` — start the next month: closes the latest
  and copies its budgets as unconfirmed. Startable: the current month, and from the
  25th the next one. The first month takes `opening`; later months refuse it. Every
  refusal is 400 with the reason. There is no separate "close".
- `PATCH /api/months` `{ opening }` — change the first month's opening amount.
- `GET  /api/categories` — the five sections in order, each with its categories
  (archived ones flagged). `POST` `{ sectionId, name }` creates; `PATCH` `{ id, name }`
  renames or `{ id, sectionId }` moves (one at a time); `PUT` `{ sectionId, ids }`
  orders a section (all its live categories); `DELETE ?id=` archives. Archiving also
  drops the category's budget from an open month where nothing was filed into it, so
  that money is free to budget again; closed months keep theirs. A name already
  live in the section (any case) is 409.
- `GET  /api/budgets?month=` — per category with a budget or a filing that month:
  `budget`, `confirmed`, `spent` (money out as positive; refunds lower it) and
  `remaining`. For an Income category `spent` is money in as a negative number (show
  it as received). `PATCH` `{ month, categoryId, amount? }` sets and confirms, or without
  `amount` confirms the copied one.
- `GET  /api/reports?year=` — the year overview and the leftover trend for one budget
  year: December to November, named by the year its January is in (2027 is December 2026
  to November 2027). Without `year`: today's, or the latest with a started month.
  `months` are the year's started months (the grid's columns); `years` lists every budget
  year with a started month. `totals` and `trend` mark the open month (`open`). Each section has its categories (live ones, and archived ones
  used that year), each with one `{month, budget, spent}` per column and the year's sums,
  plus per-month section `totals`. `totals` gives each month's income, spent, budgeted and
  leftover; `trend` gives each month's `carryIn`, `net` (what the month added) and
  `leftover` (the running total). `spent` follows `/api/budgets`: positive money out,
  negative money in for Income.
- `GET  /api/export` — everything as CSV: `{ files: [{ name, csv }] }` with
  `account.csv` (currency, bank), `months.csv`, `categories.csv`, `budgets.csv`,
  `filings.csv`, `transactions.csv` and `balances.csv`. Each `csv` is ready to write to
  a file as is (UTF-8 with a byte-order mark, comma separated, CRLF); share them
  together. File names carry no date, so put them in a dated folder if they are saved.
- `GET  /api/queue` — fetches the bank (the mock bank for test profiles), stores what
  is new, and returns the unfiled transactions newest first, each with our `id`,
  `defaultMonth`, `purchaseDate`, `merchant` (may be null) and `remittance` text.
  Split lines of one payment are separate rows. When the bank can't be fetched the
  stored queue still comes back, with `refreshError` (`BANK_TOKEN_EXPIRED`: offer to
  reconnect; `SUPABASE_ERROR`: the bank couldn't be reached), so filing never waits on the bank. The
  first-3-days month switch is the app's, starting from `defaultMonth`. Skipped
  transactions are listed too, with `skipped: true`, so the app can offer them back;
  they count in nothing (`unfiled`, each month's `inQueue`).
- `POST /api/queue` `{ transactionIds, skipped }` — skip the caller's unfiled
  transactions (`skipped: true`) or put them back (`false`); answers `{ changed }`.
  Stored on the server, so every device shows the same queue and counts.
- `POST /api/filings` `{ transactionId, month, parts: [{ categoryId, amount }] }` —
  file it; several parts make a split. Parts carry the transaction's sign (a refund
  into an expense category is positive) and add up to its amount exactly.
  `PUT` with the same body changes a filing (month, categories, split at once).
  `DELETE ?transactionId=` undoes it (back to the queue). `GET ?month=&search=&limit=`
  lists filings newest first with their parts (Settings: `limit=30`).

Refusals the app acts on, by `code` (never by message text): **409
`MONTH_NOT_STARTED`** — offer to start the month (filings and budgets); **409
`ALREADY_FILED` / `NOT_FILED`** — another device was first: refresh;
**`CATEGORY_NOT_FOUND`** (404, or 400 when archived) — offer to create it again;
**404 `INVALID_REQUEST`** — the transaction or filing is gone: refresh; **400
`INVALID_REQUEST`** — the message names the rule (wrong sign, doesn't add up).

**Transactions & saving (sheet; removed in phase 7)**
- `GET  /api/transactions` — the bank transaction queue (see product rule below).
- `POST /api/sheet/save` — categorize a transaction into the sheet. Body:
  `{ tab?, section, category, amount, transactionId, date (YYYY-MM-DD), status: "booked"|"pending" }`.
  `tab` is the month tab the app has open; without it the save goes to the
  current month. The response's `tab` says where it went.
- `DELETE /api/sheet/save` — undo the most recent save for a `transactionId`
  (reverses the money only). Body: `{ transactionId, tab? }` — pass the `tab`
  the save went to, or the current month is assumed.

**Account**
- `DELETE /api/user/account` — **delete the user's account and all
  backend-stored data.** Best-effort-revokes the Google + bank grants; leaves the
  user's Google Sheet (incl. its `_log` tab) untouched. Idempotent →
  `{ deleted: true, note }`. **This must be reachable from inside the app** — it's
  required by App Store Review Guideline 5.1.1(v). Ship a Settings action that
  calls it (with a confirmation step), then signs the user out locally.

---

## 7. Error handling contract

Every error response is `{ "code": "<CODE>", "message": "<human readable>" }` with
an appropriate HTTP status — never a stack trace. Decode `code` and branch on it;
show `message` only as a fallback. Codes:

| Code | Meaning | App reaction |
|---|---|---|
| `GOOGLE_TOKEN_EXPIRED` | Missing/invalid/expired access token (401) | Refresh the session (§4.2) and retry once; if that fails, sign in again. |
| `SESSION_EXPIRED` | The refresh token is unknown, expired or already used (401, refresh endpoint only) | Session is over — run native sign-in and exchange again (§4.1). |
| `BANK_TOKEN_EXPIRED` | Bank consent lapsed | Prompt to reconnect the bank (run §5.1). |
| `SHEET_NOT_FOUND` | Sheet/tab not accessible | Prompt to re-check the sheet or reconnect Google (§5.2). |
| `CATEGORY_NOT_FOUND` | No matching section+category row | Offer to create the category (`POST /api/sheet/category`) or pick another. |
| `SHEET_WRITE_FAILED` | Google Sheets write failed | Transient — offer retry. |
| `SUPABASE_ERROR` | Backend/DB failure | Transient — offer retry; log. |
| `INVALID_REQUEST` | Malformed/missing fields, or a bad OAuth handle | Fix the request; for finalize see §5 (404/400/403). |

---

## 8. Product rules the UI must respect

- **Pending transactions are included** in `GET /api/transactions` when the bank
  publishes them, marked `status: "pending"`. **Danske Bank publishes none**
  (verified 2026-10-25), so with Danske the queue only shows booked transactions,
  1–4 days after the purchase. Accepted trade-off when a bank does publish them: the saved amount may drift from the finally booked amount, and rarely
  a booked transaction reappears under a new id. Reconciliation is V2. When saving,
  pass the transaction's `status` (`"booked"`/`"pending"`) through to
  `POST /api/sheet/save` — it affects deduplication.
- **The app never computes cell references.** Send `{ tab?, section, category, amount,
  transactionId, date, status }`; the backend finds the month tab and the
  section+category row and does the read-modify-write.
- **A save goes to the tab the app has open** when it sends `tab` — so a salary
  paid on 28 November can be filed into December once December is started
  (`POST /api/sheet/month` with `month: "December"` works before the 1st).
- **Undo reverses money only** — the category row created by a save stays.
- **A month with no tab answers `SHEET_NOT_FOUND`** on save, undo, new category
  and budget — including when the only tab with this month's name is **last
  year's** (it sits before last month's tab, e.g. the owner's December 2025 on
  1 December 2026). Treat that 404 as "start the month": run
  `POST /api/sheet/month` with `dryRun`, then for real. Last year's tab is
  renamed to `<Month> <year>` (reported as `archived`). Don't offer to "switch to"
  a tab that sits before last month's: saves won't go there.
- **Column mapping** is user-configurable per section (which columns are category
  / budget / actual / left) and stored server-side via `/api/user/config`. The app
  configures it during onboarding; defaults exist.

---

## 9. Onboarding sequence (suggested)

Today's production app (sheet era):

1. Sign in (Google or Apple) → identity token → `POST /api/auth/session` → store
   the token pair (§4.1). On later launches, refresh instead of re-signing in.
2. `POST /api/auth/google` → read `hasConfig` / `hasSheetsAccess`.
3. If no Sheets access → run the Google Sheets consent flow (§5.2).
4. Set the sheet + column mapping → `POST /api/user/config`.
5. If no bank connection → run the bank consent flow (§5.1).
6. Load data: `GET /api/sheet/budget`, `GET /api/transactions`.
7. Provide, in Settings: bank status/reconnect, and **account deletion**
   (`DELETE /api/user/account`).

The new app (budget API; phase 3 onward):

1. Sign in with Apple (test profiles in the test world) → `POST /api/auth/session`.
2. If no bank connection → pick a country and a bank (`GET /api/auth/bank/banks`), then
   run the bank consent flow (§5.1) with that bank.
3. `GET /api/queue` once, so the account is stored. Then, while `GET /api/user/config`
   has no `currency`, show the currency picker preselected with its `suggestedCurrency`
   (the account's) and save the choice with `POST /api/user/config { currency }`. A null
   `currency` means the step isn't done.
4. `GET /api/categories` (creates the five sections) → create categories.
5. `POST /api/months { month, opening }` for the first month (the current one, or the
   next from the 25th), then distribute the pot with `PATCH /api/budgets`.
6. Then the queue (`GET /api/queue`) and filing (`/api/filings`).

## Test world (development only)

A local backend (`npm run dev` in `backend/`, with `TEST_WORLD=1` in `backend/.env`) can
run without the real bank or a Google Sheet. It runs only on a local server, never on a
Vercel preview or production, and only when `SUPABASE_PROD_URL` is set and differs from
`SUPABASE_URL`. While it is on, the backend serves test profiles only: Google and Apple
sign-in are refused, a Google or Apple session's refresh answers `401 SESSION_EXPIRED`,
test profiles connect only the mock bank, and they can't start a Google consent. Any other
backend refuses a test profile's access token and its refresh the same way.

- **Sign in:** `POST /api/auth/session` with the JSON body `{ "testProfile": "owner-test" }`
  (or `"friend-test"`, or `"new-test"`) and no identity token. `provider` is `"test"`.
  - `owner-test` and `friend-test` arrive set up, again at every sign-in: `POST
    /api/auth/google` reports `hasSheetsAccess`/`hasConfig` true, `GET /api/user/config`
    returns a column mapping, and the mock bank is connected for 90 days from the sign-in's
    test clock. They also have currency DKK and seven categories (Salary; Groceries,
    Transport, Eating out; Rent, Internet; Buffer), filled only when missing, so they land
    past onboarding.
  - They also have a month open. The first sign-in (or the first after a reset) starts the
    month of the test clock with a carry-in of 14,000.00 and budgets on the test categories
    (Groceries 3,000, Transport 600, Eating out 800, Rent 7,500, Internet 249, Buffer 1,000;
    left to budget 851). A month is started only when the profile has none, so moving the
    clock later doesn't open another one. Each sign-in fills a test category's budget in
    the latest month only when it has none there; changed budgets stay.
  - `new-test` arrives with nothing, like a fresh install: no bank, no sheet config
    (`hasConfig` false), no currency, no categories, no month. Signing in again keeps what
    it has connected since; a reset clears it.
  - `new-test`'s `currency` stays null until set, with `suggestedCurrency` DKK after the
    first queue fetch, so the currency step can be walked.
- **Bank consent (`new-test`, or reconnecting any test profile):** pick a mock bank from
  `GET /api/auth/bank/banks` (none sent means "Mock Bank", DK), then `GET /api/auth/bank?bank=…
  &country=…` gives a URL to this server's own callback, which redirects straight to
  `cleansheets://oauth/bank` with a handle (or `status=denied` for "Mock Bank (declines)");
  `POST /api/auth/bank/finalize` then connects the mock bank, for 90 days from the test clock
  sent with `GET /api/auth/bank`.
- **Reset:** the same request with `"reset": true` first wipes everything stored for the
  profile, so it starts afresh with a new `userId`. Its other sessions can't renew (refresh
  answers `401 SESSION_EXPIRED`); an access token already issued works until it expires (≤ 1 h).
- **Transactions:** `GET /api/transactions` answers from the mock bank, in the real
  shape. Sheet endpoints answer `404 SHEET_NOT_FOUND`: a test profile has no sheet.
- **Clock:** send `X-Test-Now: 2027-01-02` on any request to move "now". A bare date
  means noon UTC (that day everywhere in Europe); a full date-time is taken as sent. The
  mock bank's dates and the bank status follow it, and a mock consent (at sign-in for
  owner-test and friend-test, at `GET /api/auth/bank` otherwise) runs 90 days from it; past its end `GET /api/transactions` answers `401 BANK_TOKEN_EXPIRED`,
  as for a real bank. Session tokens and consent handles stay on the real clock.
