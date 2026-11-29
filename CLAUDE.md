# CleanSheets Backend — Agent Instructions

## What This Is
TypeScript backend deployed on Vercel (free tier). Serves as the bridge between the CleanSheets iOS app, Google Sheets API, Enable Banking PSD2 API, and Supabase database.

## Task Board
`TASKS.md` is the single source of truth for what to work on. Each task has a file in
`tasks/` defining its branch, scope, and acceptance criteria — **never exceed the scope
of the assigned task file**.

The board MUST be kept up to date as the project grows:
- Move a task to In Progress when starting it, to Done when its branch is merged.
- Any newly discovered work gets a task file in `tasks/` and a Backlog entry (with
  Fibonacci story points) BEFORE implementation starts. No untracked work.

## Cross-Repo Ledger
Work the **app** needs from this backend (and vice versa) is tracked in
`../CROSS_REPO_LEDGER.md` — a shared file at the project root, outside both git
repos, that both agents read and write directly. It is separate from `TASKS.md`
(this repo's own board) and from `openapi.json` (the API contract).

At the **start of every session, read that file — starting with the "Open items"
table at the top of it.** That table is the whole cross-repo board in one screen,
and it exists because the list keeps growing: five entries in, the prose below it
is long enough that skimming reliably misses one. Scan the table, then read only
the entries it points you at.

If an `OPEN` entry is directed `→ backend`, **you own it**: file it on this board
(`TASKS.md` + a `tasks/` file) and mark it `ACCEPTED`, or do it now if small. When
you finish, set the entry `DONE`, note anything the app side must then do (re-copy
the contract, apply a migration, re-read a doc), and move it to the Log.

When *you* need something from the app repo, add an entry there before proceeding.
Filing or changing an entry means **updating its row in that table in the same
edit**, and taking the next free id noted under it.

**Re-read the table before you call a task done** — your work may have resolved
someone else's entry, and an entry filed mid-task is the easiest one to leave
dangling. Full protocol is in the file's header.

The ledger's "Open items" table is the only list of what is open — do not copy it here.

## Git Workflow
Same as the app (owner, 2026-11-15):
- **Every task or bug gets its own branch**, pushed, and merged to `main` through a PR.
  Never merge a task branch locally.
- **Board and doc edits** (`TASKS.md`, `tasks/`, `*.md`) go straight to `main`.
- **Merging to `main` deploys production on Vercel**, so test the branch first (sandbox,
  or production read-only) and say in the PR how it was tested.
- This repo has no GitHub Actions workflow, so a PR costs no CI minutes.

## Project Structure
```
backend/
├── api/
│   ├── auth/
│   │   ├── session.ts         — sign in (identity token → session) + refresh
│   │   ├── google.ts          — setup state + Google Sheets consent + callback
│   │   └── bank.ts            — Enable Banking connect + callback + status
│   ├── sheet/
│   │   ├── structure.ts       — read sheet tabs and category rows; + `/api/sheet/list` (Drive) via rewrite
│   │   ├── save.ts            — write transaction to sheet + _log tab
│   │   ├── category.ts        — categories on a month tab: add (POST), rename (PATCH), remove (DELETE)
│   │   ├── month.ts           — start a new month tab from the latest one
│   │   └── budget.ts          — budget overview data
│   ├── transactions/
│   │   └── index.ts           — fetch transactions from Enable Banking
│   ├── user/
│   │   ├── config.ts          — get/post user config from Supabase
│   │   └── account.ts         — delete the account and all backend-stored data
│   └── docs.ts                — Swagger UI (serves openapi.json)
├── lib/
│   ├── auth.ts                — request authentication (`requireUser`) + identity-token sign in
│   ├── session.ts             — backend access/refresh token mint, verify, rotate
│   ├── errors.ts              — error codes, `ApiError`, `sendError`/`sendFailure`
│   ├── constants.ts           — values more than one file must agree on
│   ├── supabase.ts            — Supabase client singleton
│   ├── crypto.ts              — token encryption/decryption
│   ├── pendinggrants.ts       — one-time handles for the two-step OAuth connects
│   ├── time.ts                — whole-second timestamps for every date-time served
│   ├── sheets.ts              — Google Sheets API calls (+ the shared Google OAuth client)
│   ├── sheetlayout.ts         — reading the dashboard layout from fetched cells (pure; no API calls)
│   ├── saveflow.ts            — the save pipeline: config, month tab, columns, dedup gate, Actual write
│   ├── logtab.ts              — the hidden `_log` tab: rows and the dedup key
│   ├── formularefs.ts         — predicting how references move or rename (pure)
│   ├── sheetedit.ts           — planning a formula-safe row insert/delete (pure)
│   ├── sheeteditrun.ts        — applying, checking and undoing a row edit
│   ├── categoryedit.ts        — add/rename/remove a category on a month tab
│   ├── budgetedit.ts          — set a budget / move budget between categories
│   ├── newmonth.ts            — planning a new month tab from the latest one (pure)
│   ├── newmonthrun.ts         — creating it, checking it, removing it on a mismatch
│   ├── drive.ts               — Google Drive API helper (metadata only: the sheet picker's list)
│   └── enablebanking.ts       — Enable Banking API helper
├── supabase/migrations/       — SQL migrations
├── test/                      — `npm test`: unit tests for the pure logic, + fixtures/
├── tasks/                     — task board task files (see TASKS.md)
├── openapi.json               — OpenAPI spec, rendered at /api/docs
├── TASKS.md                   — task board
├── tsconfig.json
└── package.json
```

## Responsibilities
1. Google OAuth — sign in, token exchange, refresh token management
2. Enable Banking OAuth — bank connection consent flow, token management
3. Google Sheets API — read current Actual cell value, add amount, write back, write to `_log` tab
   — plus Google **Drive** (`drive.metadata.readonly`, task 22) for one thing only: listing the
   account's spreadsheets so the app's onboarding picker has something to show. Names and ids,
   never a document's contents. **The Drive API must be enabled on the Google Cloud project**, or
   every call 403s `SERVICE_DISABLED` (mapped to a 500 — a deployment fault, not a user reconnect)
4. Supabase — store and retrieve user config (sheet ID, column mapping, encrypted tokens)

Free tier enforcement is NOT implemented in this release. Skip it entirely.

## Running locally (the iOS app depends on this)
```bash
cd backend        # ← MUST be this directory, not the project root
vercel dev        # http://localhost:3000
```
`vercel dev` serves whatever directory it is launched in. The project root holds
only `app/` and `backend/` — **no `api/` folder** — so a root-launched server
answers **404 to every `/api/*` path** while still printing "Ready! Available at
http://localhost:3000". The iOS app's Debug build points at this port, so the
whole app then fails with `HTTP_404` on every call and the bug looks like it is
client-side. It is not.

Health check (no token needed):
```bash
curl -s -i localhost:3000/api/auth/bank/status | head -1
# 401 → serving correctly  ({"code":"GOOGLE_TOKEN_EXPIRED", ...})
# 404 → wrong directory, restart from backend/
```

## Tech Stack
- Language: TypeScript (all code, including `api/` functions — Vercel compiles `.ts` natively)
- Runtime: Node.js on Vercel serverless functions
- Database: Supabase (PostgreSQL)
- Bank data: Enable Banking (PSD2)
- Sheet access: Google Sheets API v4
- Auth: Sign in with Google or Apple (identity-token verification on every request)

## Authentication
Two token kinds, and the distinction matters (task 19):

- **Identity token** — a Google ID token or Apple identity token from the device's
  native sign-in. Accepted by **exactly one** endpoint, `POST /api/auth/session`,
  which verifies it (with Google, or against Apple's JWKS), maps the verified
  `(provider, subject)` to a stable internal `user_id`, provisions the row on
  first sign-in, and exchanges it for a session.
- **Access token** — the backend's own short-lived (1 h) HS256 token, carried as
  `Authorization: Bearer <access_token>` on **every other request** and verified
  locally by `getVerifiedUser` (`lib/auth.ts`). Paired with a long-lived,
  single-use refresh token (`POST /api/auth/session/refresh`) so the app renews a
  session without a fresh identity token — Apple's expire in ~10 minutes and
  cannot be refreshed on-device.

Never trust the user ID from the request body: identity always comes from the
verified token.

### Two Google OAuth clients — read this before debugging a rejected sign-in
The same Google project holds **two** OAuth clients, doing different jobs:

- **Web client** (`GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` + `GOOGLE_REDIRECT_URI`)
  — the server-side Sheets consent flow. Only a web client can have a secret and a
  redirect URI.
- **iOS client** (`GOOGLE_IOS_CLIENT_ID`) — what the app's native Sign in with
  Google uses (`GIDClientID` in its Info.plist). It has no secret.

A Google ID token's `aud` is **whichever client minted it**. So the app's sign-in
tokens carry the *iOS* client id, and `verifyGoogleToken` must accept both — it
passes `googleAudiences()` (an array) to `verifyIdToken`. Neither id is a secret;
the iOS one ships inside the app binary.

**The trap, and why this is written down** (task 21 / ledger CR-04): when the
audience does not match, `POST /api/auth/session` answers
**`401 GOOGLE_TOKEN_EXPIRED "Missing or invalid identity token"`**. That code is a
catch-all for *"we could not verify this token"* — it does **not** mean the token
expired. `verifyGoogleToken` swallows the underlying exception and returns `null`,
so the real reason never reaches the logs or the client.

If sign-in from a client 401s here, check the audience **first**: decode the
token's payload (`aud`) and compare it against `GOOGLE_CLIENT_ID` and
`GOOGLE_IOS_CLIENT_ID`. A new client — Android, a second iOS target, a staging
app — needs adding to `googleAudiences()` or it will fail exactly this way, and
the error text will point at the wrong thing. Symptoms that look like a network or
token-lifetime problem but reproduce *every single time* are almost always this.

## Security Requirements
This backend handles financial data. Every task must satisfy these; task 09 audits them
before production use.

- **ID token verification**: identity is provider-agnostic (task 16). At sign-in
  (`POST /api/auth/session` → `signInWithIdentityToken`) the bearer token is a Google ID
  token (verified via google-auth-library, `aud === GOOGLE_CLIENT_ID`) or an Apple
  identity token (RS256 against Apple's JWKS, `iss === https://appleid.apple.com`,
  `aud === APPLE_CLIENT_ID`); both check signature and expiry, and map to a stable
  internal `user_id`. User identity comes ONLY from the verified token — never from
  request body/query.
- **Session tokens** (task 19): every other endpoint authenticates with the backend's own
  access token via `getVerifiedUser` — HS256 over a key derived from `ENCRYPTION_KEY`
  (HKDF, its own `info`), header pinned by construction so no `alg` is ever read from the
  token, and issuer/type/expiry/`sub` all checked. Refresh tokens are 32 random bytes,
  stored ONLY as a SHA-256 hash in `user_sessions`, and single-use: each refresh consumes
  the presented token and issues a new pair. Never log either token.
- **Token encryption**: AES-256-GCM (authenticated encryption) with a random IV per
  value, key from `ENCRYPTION_KEY`. Never CBC/ECB.
- **Supabase access**: the backend uses `SUPABASE_SERVICE_ROLE_KEY` (RLS is enabled, so
  the anon key cannot access tables). The service role bypasses RLS — per-user isolation
  is enforced in code: every query filters by the verified caller's internal `user_id`
  (`users.id`, from `getVerifiedUser`).
- **OAuth CSRF**: both Google and Enable Banking consent flows use a `state` parameter
  bound to the user, validated on callback.
- **Ownership**: every read/write (transactions, saves, undo, config) operates only on
  rows and sheets belonging to the verified caller's internal `user_id`.
- **Input validation**: validate every request body/query with zod; reject with
  `INVALID_REQUEST`. Bound amounts to sane numeric ranges.
- **No secret leakage**: never log tokens, PEM keys, or sheet contents. Error responses
  expose only the structured `code`/`message` — no stack traces.
- **Deferred**: rate limiting is not in MVP (Vercel free tier); revisit before public
  launch.

## Google Sheets Logic
The iOS app sends `{ section: "Expenses", category: "Groceries", amount: 195.32, transactionId: "abc123" }`. The backend is responsible for:
1. Finding the current month tab (named e.g. "July")
2. Scanning column F to find the row where section + category match
3. Reading the current Actual value from column H
4. Adding the transaction amount
5. Writing the new total back to column H
6. Writing a deduplication entry to the `_log` tab

The iOS app never sends cell references. All sheet navigation happens in the backend.

**Pending transactions (product decision 2026-07-11):** `GET /api/transactions`
includes reserved/pending bank transactions (marked `status: "pending"`) so users
can categorize a purchase instantly, while they still remember it. Accepted
trade-offs: the saved amount may drift from the finally booked amount, and (rarely)
a booked transaction reappears under a new id. Reconciliation is deferred to V2 —
see `tasks/04-transactions.md` for details. Do not change this behavior without a
new product decision.

**But Danske Bank publishes none** (verified 2026-10-25 against production, app task
49: `transaction_status=PDNG` returns 200 with zero entries while the reservation is
visible in Danske's own app). For the only bank in use, the queue fills 1–4 days after
a purchase. Catching a spend when it happens is Phase 2 work on the phone side
(`../TESTING-1.0.md` #4), not something this endpoint can fix.

**Every bank call is "unattended" today.** `lib/enablebanking.ts` sends no PSU headers
(`Psu-Ip-Address`, `Psu-User-Agent`), so a bank may count each fetch against PSD2's limit of
4 unattended accesses per day. Danske does not enforce it (11 fetches in 40 s all answered,
task 29); task 37 adds the headers for banks that do.

## Sheet Column Mapping
Default columns (user-configurable, stored in Supabase):
- Column F — category names
- Column G — Budget
- Column H — Actual (read-modify-write target)
- Column I — Left (formula, never written to)

## Error Responses
Always return structured errors. Every error response must include a `code` field:
```json
{ "code": "SHEET_WRITE_FAILED", "message": "Human readable description" }
```

Error codes, with what each really covers (the names predate some uses; renaming is a contract change in both
repos, so it waits for a public launch; `openapi.json`'s `Error.code` says the same):
- `SHEET_WRITE_FAILED` (500) — a Sheets write failed; also Google's rate limit (429, "try again in a minute") and a
  structural edit that couldn't be fully restored. The app offers Retry
- `SHEET_NOT_FOUND` (404) — no sheet configured, sheet/tab not accessible, or no tab for the current month
  (including last year's tab with this month's name)
- `BANK_TOKEN_EXPIRED` (401) — no bank connection on file, or the consent expired/was revoked; user must reconnect
- `GOOGLE_TOKEN_EXPIRED` (401) — any missing/invalid/expired backend access token (the app refreshes the session and
  retries); at sign-in a rejected identity token; on sheet endpoints a missing, revoked or scope-less Google grant
  (re-consent). The message tells them apart
- `SESSION_EXPIRED` (401) — refresh token unknown, expired or already used; the session is over and the user must
  sign in again. Only `POST /api/auth/session/refresh` returns it
- `SUPABASE_ERROR` (500/502) — any backend-side failure, not only Supabase: Enable Banking outages and rejected app
  credentials, server misconfiguration, unexpected exceptions
- `CATEGORY_NOT_FOUND` (404) — section box or category not found on the tab
- `INVALID_REQUEST` — 400 malformed input, 403 a consent handle that belongs to another account, 404 an unknown or
  used consent handle, 405 an unsupported method, 409 a refusal with a reason the app shows (already saved, name
  taken, formula can't be kept intact)

## Environment Variables
Set in Vercel dashboard. Never hardcode secrets.

```
SUPABASE_URL                   — production project on Vercel; the cleansheets-dev project in local .env
SUPABASE_SERVICE_ROLE_KEY      — server-side only; RLS is enabled, anon key cannot access tables
GOOGLE_CLIENT_ID               — the WEB OAuth client: server-side Sheets consent, and an accepted sign-in audience
GOOGLE_CLIENT_SECRET
GOOGLE_IOS_CLIENT_ID           — the iOS OAuth client the app signs in with; its ID tokens carry this as `aud`. Optional (unset = web client only), but sign-in from the app 401s without it. Not a secret — it ships in the app binary. See Authentication
GOOGLE_REDIRECT_URI            — optional; defaults to production callback, set to localhost in Development
APPLE_CLIENT_ID                — Sign in with Apple audience: the app's Apple client id (iOS bundle id, or Services ID for web). Apple identity tokens are accepted only when `aud` matches. Required for Apple login (task 16)
ENABLE_BANKING_APP_ID
ENABLE_BANKING_PRIVATE_KEY     — full PEM contents as a single env var
ENABLE_BANKING_ENV             — "sandbox" or "production"
ENABLE_BANKING_REDIRECT_URI    — optional; defaults to production callback, set to localhost in Development
ENABLE_BANKING_CONSENT_DAYS    — optional, DEV ONLY: consent validity in days (float, (0, 180]; default 90). Short values (e.g. 0.01 ≈ 15 min) let the BANK_TOKEN_EXPIRED path be tested for real. Never set in production (Vercel)
ENCRYPTION_KEY                 — AES-256-GCM key for encrypting tokens in Supabase
```

### Where to set them — two traps that each cost a session

**`vercel dev` reads `backend/.env`, not `.env.local`** — the opposite of the
usual Vercel convention. Both files exist and overlap, and the failure is quiet:
edit `.env.local`, restart, and the server keeps serving the old value from
`.env`, so a rotated credential looks like it worked while the old one is still
in play (2026-10-24). **Change secrets in `.env`, and keep `.env.local` in step
so the two cannot disagree.** Do not delete `.env` as "redundant": it carries
`GOOGLE_IOS_CLIENT_ID`, and without it every iOS sign-in is refused with
`401 GOOGLE_TOKEN_EXPIRED` — CR-04's symptom from a different cause.

**A variable must be set on every Vercel target that needs it.** They are
per-target (Production / Preview / Development), and a var present on one is
*absent* on the others. Production had no `GOOGLE_IOS_CLIENT_ID` or
`APPLE_CLIENT_ID` until 2026-10-25, so the first real sign-in against production
failed exactly as it had in dev two days earlier. Check with `vercel env ls`,
which lists the target beside each name.

**Vercel will not show you a value back.** `vercel env pull` returns
`[SENSITIVE]` for encrypted vars (older CLIs returned an empty string, which
looks like a misconfiguration and is not). You can write them and verify
behaviour; you cannot read them.

### Sandbox → production

Not "purely an `ENABLE_BANKING_ENV` change", as this file used to claim. The
production application is a **different application** with its own credentials,
so all three move together:

- `ENABLE_BANKING_APP_ID` → the production app's id
- `ENABLE_BANKING_PRIVATE_KEY` → that app's PEM (a different key pair)
- `ENABLE_BANKING_ENV` → anything other than `sandbox`, which only controls
  whether `defaultAspsp()` supplies the Mock ASPSP

The production app must also have the **https** callback registered in Enable
Banking's control panel — it redirects to the URL registered on the
*application*, not the one the request asks for, and production rejects
`http://localhost` outright. Done 2026-10-25: Production uses the production
app, Preview stays on the sandbox app against `cleansheets-dev`.

## Token Encryption
Before implementing, research current best practices for encrypting OAuth tokens stored in Supabase with Node.js on Vercel. Use AES-256-GCM with `ENCRYPTION_KEY` env var (see Security Requirements). The crypto helper lives in `lib/crypto.ts`.

## Supabase Schema
The project has "automatically expose new tables" disabled: every new table's
migration MUST explicitly `grant all privileges on table ... to service_role`
(and never to anon/authenticated).

Users table keyed to a provider-agnostic internal identity (task 16). Stores:
- `id` (uuid, primary key) — the stable internal user id every query filters on
- `auth_provider` + `provider_subject` — unique together; the login identity
  (`google`/`apple` and that provider's `sub`). A pre-Apple Google user migrates to
  `(google, <old google_id>)` with no data loss.
- `sheet_id` — Google Sheet ID
- `column_mapping` — JSON object per section (e.g. `{ "Expenses": { "category_col": "F", "actual_col": "H" } }`)
- `bank_access_token` — encrypted
- `bank_refresh_token` — encrypted
- `bank_token_expiry`
- `google_refresh_token` — encrypted; the Google Sheets consent, decoupled from login
  (an Apple-login user connects a Google account here; it need not match any login)
- `created_at`, `updated_at`

`user_sessions` holds the backend sessions (task 19): `token_hash` (SHA-256 of the
refresh token — the token itself is never stored), `user_id`, `expires_at`,
`created_at`. Rows are consumed on refresh and deleted with the account.

## Coding Principles
- Simple and readable over clever
- Each `api/` file handles one feature area — no cross-importing between api files
- **At most 12 files in `api/`.** Vercel's Hobby plan deploys 12 functions; a 13th fails
  every deployment, and production quietly stays on the last good build. A new endpoint
  goes into an existing file behind a `vercel.json` rewrite (`?action=…`), like the auth ones
- Shared logic goes in `lib/` only
- Sandbox vs production controlled by env var, never by code branching on feature names
- No over-engineering — if it's not needed for the current feature, don't build it
- No free tier enforcement logic in this release
- Every added or changed endpoint MUST be reflected in `openapi.json` (rendered at
  `/api/docs`) in the same branch — the Swagger page is the primary manual test tool

## Code conventions
Agents follow these on every change (task 31, from task 30's review). The owner does not
read the code, so it has to stay readable without them. They add to Coding Principles
above and never override Security Requirements.

**Size and responsibility.** One `api/` file is one feature area (routing, validation, the
response); one `lib/` module is one job. Split when an `api/` file passes about **250
lines** or a `lib/` module about **300**, or sooner when it holds two jobs that change for
different reasons — e.g. calling the Google API and parsing the sheet layout are two jobs.
Split along the job, not the line count. A function doing three steps that each need a
comment is three functions.

**One copy of each rule.** Logic two endpoints share lives in `lib/` from the second use,
not copied: the auth check, error-to-status mapping, the layout scan, the Actual-cell
update. Before writing a helper, search `lib/` for one that already exists.

**Comments say why, in the present tense.** A sentence or two on why the code is the way
it is, or what would go wrong without it. Not what the next line obviously does.
- **No history in code:** no task numbers, ledger ids, spec section numbers, dates, "the
  owner found", or the story of how a bug was found. That belongs in the commit message
  and the task file, where it is dated and cannot go stale.
- A file header is a short paragraph: what the file is for and the one thing a reader
  must know. Not a changelog.
- When code changes, fix or delete the comments — and error messages — it made untrue.

**Names.** A name means one thing across the backend; a function is named for what it
does now, not what it did when it was written. Routes are the contract with the app and
are not renamed casually — rename the function, keep the route.

**Error responses.** Use the existing codes in Error Responses; don't invent one without a
contract change in `openapi.json` and a ledger entry for the app. Messages tell the caller
what to do next and name only real endpoints.

**No dead code.** Delete unused code and exports rather than leaving them for later, and
never commit commented-out code. Git has it. Don't export a function "for tests" unless a
committed test uses it.

**Tests come with behaviour.** Every behaviour change adds or updates a committed test —
not a throwaway stub. Pure logic (layout scans, dedup keys, mapping, status computation)
is tested directly; Google, Enable Banking and Supabase calls are checked against
sandbox/Preview and described in the PR. A pure move or rename changes no test except to
follow it, and says so in its PR. Run `npm run typecheck` and `npm test` before pushing.
Tests live in `test/` (`node --test` through `tsx`); shared sheet fixtures are in
`test/fixtures/`.

**Say when it got harder.** If a change makes something harder to follow (a workaround, a
second path, a known gap), say so in the task file's Done note so a later task can pay it
back.

## Key Files to Read First
Before making changes, always read:
- `TASKS.md` and your assigned task file in `tasks/` — scope and acceptance criteria
- `lib/auth.ts` + `lib/session.ts` — understand the two-token auth model
- `lib/supabase.ts` — understand the client setup
- `lib/sheetlayout.ts` + `lib/sheets.ts` — how the layout is read, and how the sheet is called
- `lib/enablebanking.ts` — understand the API auth pattern

## External Documentation
- Enable Banking App IDs: sandbox `aa4b88a1-8b11-4065-881c-44a4435887e0` (Preview + local dev); production `d68013c4-50f9-4f6f-8155-8fcdf490eddf` (Vercel Production, restricted mode: only the owner's linked accounts). Since late October 2026, Enable Banking answers support for restricted personal-use apps with an AI assistant only; human support is for trial/evaluation customers (ask about it with the production quote)
- Enable Banking sandbox redirect: `https://backend-beryl-phi-32.vercel.app/auth/bank/callback`
- Google OAuth redirect: `https://backend-beryl-phi-32.vercel.app/auth/google/callback`
- Vercel URL: `https://backend-beryl-phi-32.vercel.app`
- Supabase URL (production): `https://hywunivmwlzaopocrkub.supabase.co` — used by the Vercel deployment ONLY
- Supabase URL (dev): `https://iwpsheuwrxatxnpgzhbk.supabase.co` (`cleansheets-dev`) — local dev talks to this one via `.env`/`.env.local`; both projects run the same migrations from `supabase/migrations/`
- Product spec: `/Users/kris/Documents/Projects/CleanSheets/Specs/SheetSync ProductSpec.docx`
- UI designs: `/Users/kris/Documents/Projects/CleanSheets/Designs/`
