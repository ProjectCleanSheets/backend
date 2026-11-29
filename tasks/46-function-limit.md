# 46 — Stay under Vercel Hobby's 12-function limit

- **Status:** Done 2026-11-29 (PR #9). Bug, found when PR #8 (task 35) failed to deploy.
- **Size:** 1 pt.

## Why
Vercel's Hobby plan deploys at most **12 serverless functions**; each file in `api/` is one.
Task 35 added `api/sheet/month.ts` as the 13th, and every deployment since has failed, so
production still serves the build before it.

## Scope
Fold `GET /api/sheet/list` into `api/sheet/structure.ts` behind a rewrite
(`/api/sheet/list` → `/api/sheet/structure?action=list`), the pattern the auth endpoints
already use. The route, request and response stay the same. Write the limit into `CLAUDE.md`
so the next endpoint is added to an existing file.

## Done when
`api/` holds 12 functions, a deployment succeeds, and `/api/sheet/list`, `/api/sheet/structure`
and `/api/sheet/month` all answer 401 without a token on production.
