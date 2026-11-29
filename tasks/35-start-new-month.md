# 35 — Start a new month (backend)

- **Status:** Done 2026-11-29 (PR #8). Approved 2026-11-11. From `../../TESTING-1.0.md` #5. **After task 32.**
  Pairs with app task 59 (ledger CR-10).
- **Size:** 3 pts.

## Scope (owner's choice: option A — copy first, then edit)
`POST /api/sheet/month` with `dryRun` support:
1. Find the **latest month tab** and duplicate it (`duplicateSheet`). Name the copy with the
   current English month name. Refuse if that name already exists.
2. **Empty plain numbers** in every mapped section's actual column. Never touch formulas.
3. **Roll month references forward inside the new tab:** a formula pointing at a month tab
   moves one month on (`='September'!H40` in October becomes `='October'!H40` in November).
4. **Other tabs** that reference month tabs (e.g. a yearly summary): detect formulas that
   would need the new month and return the exact proposed change. Apply it only when the
   app sends the owner's approval.
5. If any formula can't be understood well enough to roll forward, **don't create the
   month**: return the cell and the reason. Delete the copy if it was already made.
6. The response (and the dry run) is a summary: copied from which tab, amounts cleared,
   formulas kept, references rolled forward, proposed changes to other tabs.

## Done when
Against a copy of the owner's sheet: November is created from October with every formula
intact, carry-over references rolled forward, plain actuals empty, and the summary matches
what happened. A sheet with an unreadable formula is refused with nothing left behind.

## Done note
- Endpoint: `POST /api/sheet/month { month?, dryRun?, approve?: [cell] }` → summary (`source`, `target`,
  `archived`, `cleared`, `formulasKept`, `referencesRolled`, `labelsRenamed`, `proposals`, `resolves`, `created`).
- Source is the month before the target, else the last month tab in sheet order; references roll by the gap.
- **Last year's tab** (same name, before the source) is renamed `<Month> <year-1>` in the same batchUpdate (owner, 2026-11-29).
  `findMonthTab` treats such a tab as missing, so saves/undo/new category/budget answer 404 on the 1st until the month is started.
  It only applies when the sheet is in month order (month-2 before month-1); otherwise names alone decide, as before.
- Not handled: the Start/End date cells are copied unchanged (the owner's sheet doesn't keep them current anyway), and a
  yearly summary that *needs a new column* for the month gets no proposal — only references to a missing tab plainly
  meaning this month (e.g. `Dec`) are proposed.
- Live, on the owner's test copy (`1Dkw…`, now named "test clean sheets"): dry run changed nothing; run: Dec → `December 2025`
  with identical cells, new December after November, 39/39 formulas (C8 rolled), 19/19 actuals emptied, B2 renamed, only
  approved `Overview!C4` changed, no new errors; repeat refused 409; copy restored to its original state.
