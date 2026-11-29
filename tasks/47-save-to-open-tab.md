# 47 — Save into the tab the app has open

- **Status:** Done 2026-11-29. Owner request: pay lands on 28–30 November and belongs to December.
- **Size:** 1 pt. App side: app task 73 (ledger CR-11).

## Why
A save always went to the current calendar month's tab, so a salary filed on 30 November
landed in November even after December was started. The owner wants the save to go to
whichever month the app has open.

## Scope
- `POST /api/sheet/save` takes an optional `tab`; `DELETE /api/sheet/save` too (the tab the
  save went to, so a later undo reverses the right month). Without it, today's behaviour.
- `POST /api/sheet/category` with a transaction may now name `tab` as well.
- A named tab must be an English month name and not last year's tab of that name
  (`resolveSaveTab` in `lib/saveflow.ts`, same rule as `findMonthTab`); otherwise 404
  `SHEET_NOT_FOUND`.
- Starting next month early needed nothing: `POST /api/sheet/month` already takes `month`.
