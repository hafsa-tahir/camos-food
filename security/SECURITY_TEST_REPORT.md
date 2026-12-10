# Security Test Report (branch `security/hardening`)

All results below were actually run locally on Windows / Node 24. Nothing was run against live Supabase or Stripe.

| Check | Command | Result |
|---|---|---|
| Type check | `npx tsc --noEmit` | Pass (exit 0), Next 16.5.1 |
| Unit + static guards | `npm test` | 33/33 pass |
| DB security tests (PGlite) | `npm test` | 27/27 pass |
| Production build | `npx next build` | Pass; Proxy recognised |
| Secret scan | `node scripts/secret-scan.mjs` | Clean (canary detection verified) |
| Mutation check | granted UPDATE on customers | credit attack then succeeded, so the DB tests are meaningful |
| Dependency audit (prod) | `npm audit --omit=dev` | Was 4 (1 critical). Next upgraded 16.3.5 -> 16.5.1: critical cleared. Remaining: 2 high |
| ESLint | `npx eslint src --quiet` | 77 errors at last full run, mostly pre-existing (`no-explicit-any`, unescaped entities); not re-run after the final edits |

## Remaining audit findings
- `zod` < 4.6.6 (memory exhaustion on oversized collections): fix is a breaking major upgrade, not applied. Mitigated by array `.max()` caps and request size limits. Release blocker to decide.
- `source-map-js`: fixable with `npm audit fix`, not yet applied (npm audit fix hung earlier).

## NOT verified
- Live Supabase (RLS as deployed, grants, RPC permissions), real Auth, SMTP/email verification, MFA enrolment.
- Real concurrent-connection races (PGlite is single-connection; row locks and unique indexes are relied on and tested sequentially).
- Storage bucket policies and signed URLs (migration 007 untestable in PGlite).
- Stripe test-mode webhooks, JazzCash upload end to end, browser E2E, visual regression.
- CSP is report-only, not enforced.
