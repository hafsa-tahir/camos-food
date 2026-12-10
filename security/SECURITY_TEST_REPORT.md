# Security test report (final release-candidate verification)

Branch `security/hardening`. Machine: Windows 11, Node 24.21, npm; PostgreSQL 17.12 from the `embedded-postgres` dev
dependency (official binaries); Chrome (installed locally) driven by `playwright-core`. **Everything below was actually
executed against the final source code**; outputs were captured to files and the numbers are copied from them. Nothing
ran against your live Supabase project, Stripe, or any production data.

## 1. Results at a glance

| # | Check | Command | Passed | Failed | Skipped | Exit | Environment / Mocks |
|---|---|---|---|---|---|---|---|
| 1 | Clean install | `npm ci` | - | - | - | 0 | Local Node 24 / Windows |
| 2 | Dependency tree check | `npm ls --depth=0` | - | - | - | 0 | Local `node_modules` |
| 3 | Type check | `npx tsc --noEmit` | - | - | - | 0 | Local TS 5.9.3 |
| 4 | ESLint | `npx eslint src` | 0 errors | 0 errors | - | 0 | 64 warnings (pre-existing unused vars / `<img>`) |
| 5 | Unit + static + migration guards | `npm run test:unit` | **47** | 0 | 0 | 0 | Pure Node (23 unit, 14 static, 10 migration guards incl. 008 & 009) |
| 6 | PGlite database security tests | `npm run test:db` | **30** | 0 | 0 | 0 | In-process PGlite WASM (incl. no self-redemption, stacking, 90d FIFO expiry, refund edge cases) |
| 7 | Real PostgreSQL 17 (concurrency + RLS + legacy migration + preflight) | `npm run test:pg` | **53** | 0 | 0 | 0 | Real PostgreSQL 17.12, independent TCP connections (27 concurrency incl. expiry/spend/refund/proof/coupon/webhook races, 14 RLS, 12 migration) |
| 8 | HTTP security + auth + payment tests | `npm run test:app` (part 1) | **71** | 0 | 0 | 0 | Built app (`next start`) + **local mock of Supabase** (34 HTTP, 20 auth, 17 payment/checkout/coupon-validate) |
| 9 | Browser regression smoke (desktop + mobile) | `npm run test:app` (part 2) | **27** | 0 | 0 | 0 | Headless Chrome via `playwright-core` + **local mock of Supabase** (11 pages × 2 viewports + 5 admin gating tests) |
| 10 | SQL mutation testing (isolated copies) | `node scripts/mutation-check.mjs` | **12/13 caught** | 0 gaps | 0 | 0 | 1 equivalent mutant (`M3`: CHECK still blocks); `M3b` caught; authoritative SQL hash unchanged (`c0f6a96a35b4b3a9`) |
| 11 | Production build | `npx next build` | 41 pages | 0 | - | 0 | Next.js 16.5.1, Proxy recognised |
| 12 | Production-only dependency audit | `npm audit --omit=dev` | **0 vulns** | 0 | - | 0 | Production dependency graph |
| 13 | Full dependency audit | `npm audit` | 0 crit / 0 high | 7 moderate | - | 1 | 7 moderate are **dev-only** (ESLint / `typescript-eslint` / `minimatch`) |
| 14 | Secret scan (tracked files + git history) | `node scripts/secret-scan.mjs` | clean | 0 | - | 0 | Positive-control canary detected (exit 1) and removed (exit 0) |
| 15 | Production build credential scan | `node scripts/scan-build.mjs` | clean | 0 | - | 0 | 971 files checked against 4 secret-named vars + `service_role` JWT check; canary verified |
| 16 | Actual Supabase integration tests | - | **NOT TESTED** | - | - | - | No isolated Supabase project or Docker available locally |
| 17 | Gitleaks | - | **NOT RUN** | - | - | - | `gitleaks` binary not installed locally |

**Total automated tests executed in the final run:** 47 + 30 + 53 + 71 + 27 = **228 tests, 0 failed, 0 skipped**.

## 2. Real PostgreSQL 17 concurrency test report (`tests/pg/concurrency.test.mjs`)

Every scenario ran against an isolated local PostgreSQL 17.12 cluster (`127.0.0.1`, random port, database `camos_test_concurrency`) over independent pooled TCP connections (`pg.Pool`, max 24).

| Scenario | Independent Connections | Concurrent Requests | Expected Result | Actual Result | Final Database State | Status |
|---|---|---|---|---|---|---|
| Single-use coupon race + duplicate settlements | 8 | 20 (12 racers + 8 settlements) | 1 winner; discount 100 once; owner reward 200 once | 1 winner; discount 100; reward 200.00 | `redemptions=1`, `times_used=1`, 1 `referral_reward` row | **PASS** |
| Multi-use coupon (max 3) race | 3 | 10 | 3 succeed | 3 succeeded | `coupon_used` raised for the other 7 | **PASS** |
| Credit spend burst (balance 1000, 14 × 400) | 14 | 14 | Sum spent = 1000, balance 0, ledger = balance | Spent 1000, balance 0.00 | Ledger sum equals balance, never negative | **PASS** |
| Concurrent debits (10 × -60 on balance 100) | 8 | 10 | Exactly 1 succeeds, balance 40 | 1 succeeded | Balance never negative; ledger = balance | **PASS** |
| Idempotent checkout burst (same key) | 15 | 15 | 1 order, 2 items, 1 redemption, 1 credit spend, 1 pending subscription, 14 replays | `orders=1`, `replays=14` | Credit 200→50 (150 once) | **PASS** |
| Same idempotency key, different contents | 4 | 4 (2 variants) | 1 order for the key; mismatching variant refused (`idempotency_conflict`) | 2 ok, 2 refused | Exactly 1 order row for the key | **PASS** |
| Stripe-style settlement burst | 12 | 12 | 1 real settlement, 1 reward, 1 activation | 1 real settlement | 1 verified history row; subscription active once; reward once | **PASS** |
| Settle vs. cancel race (20 rounds × 2) | 2 per round | 40 | Every round ends in exactly one consistent state | Settled 20, cancelled 0, inconsistent 0 | Ledger = balance for owner and buyer in every round | **PASS** |
| Concurrent refunds of a rewarded order | 6 | 6 | Reward reversed once (600→0) | Balance 0, 1 reversal row | Ledger = balance | **PASS** |
| Duplicate JazzCash reference on 2 orders | 2 | 2 | 1 order accepted | 1 accepted | 1 live `payment_transactions` row for the reference | **PASS** |
| Database rate limiter burst (limit 10) | 24 | 60 | Exactly 10 allowed | 10 allowed | All denied rows carry `retry_after >= 1` | **PASS** |

Additional deterministic-overlap concurrency tests (all **PASS**): distinct backend PID sanity check; coupon row-lock blocking while TX A is open; rollback releasing coupon reservation; credit row-lock blocking; credit rollback on failed checkout; 25 concurrent admin credit top-ups + 10 duplicate idempotency keys; independent customer keys; 6 duplicate admin payment approvals; 10 concurrent duplicate webhook event IDs.

## 3. SQL mutation testing (`scripts/mutation-check.mjs`)

All 13 mutations were applied **only to temporary copies** of `supabase/migrations/`. The SHA-256 hash of the authoritative `supabase/migrations/` directory was identical before and after (`c0f6a96a35b4b3a9`).

| ID | Mutation (on temporary copy) | Target Suite | Result |
|---|---|---|---|
| M1 | Remove `(customer, idempotency_key)` advisory lock | `concurrency.test.mjs` | **CAUGHT** (2 failed) |
| M2 | Remove `FOR UPDATE` on coupon lookup | `concurrency.test.mjs` | **CAUGHT** (2 failed) |
| M3 | Remove `account_credit + p_amount >= 0` guard in `_credit_apply` | `concurrency.test.mjs` | SURVIVED (equivalent mutant: `customers_credit_nonneg` CHECK still blocks) |
| M3b | Remove both `_credit_apply` guard AND `customers_credit_nonneg` CHECK | `concurrency.test.mjs` | **CAUGHT** (1 failed) |
| M4 | Remove `request_hash` idempotency conflict check | `concurrency.test.mjs` | **CAUGHT** (1 failed) |
| M5 | Grant `UPDATE(account_credit)` on `customers` to `authenticated` | `rls.test.mjs` | **CAUGHT** (3 failed) |
| M6 | Grant `EXECUTE` on financial functions to `authenticated` | `rls.test.mjs` | **CAUGHT** (2 failed) |
| M7 | Restore `USING(true)` policy on `weekly_subscriptions` | `rls.test.mjs` | **CAUGHT** (1 failed) |
| M8 | Grant `INSERT, UPDATE` on `orders` to `authenticated` | `rls.test.mjs` | **CAUGHT** (1 failed) |
| M9 | Pay referral reward on `total = 0` credit-only orders | `db/security.test.mjs` | **CAUGHT** (1 failed) |
| M10 | Settle without verifying `p_received >= v_order.total` | `db/security.test.mjs` | **CAUGHT** (1 failed) |
| M11 | Leave `increment_credit` executable | `rls.test.mjs` | **CAUGHT** (1 failed) |
| M12 | Remove `admin_users` check from `admin_adjust_credit` | `db/security.test.mjs` | **CAUGHT** (1 failed) |

## 4. Dependency security summary

| Package | Version | Advisory | Severity | Scope | Status |
|---|---|---|---|---|---|
| `next` | `16.5.1` (was `16.3.5`) | Critical advisory fixed in 16.5.1 | Critical | Production | **Resolved** |
| `zod` | `4.6.7` (was `3.25.76`) | GHSA-mrhx-c7xc-m3w5 | High | Production | **Resolved** (Zod 4 migration complete) |
| `source-map-js` | `1.3.0` via `overrides` | GHSA-68fv-2mgg-jv7q | High | Production build (`postcss`) | **Resolved** |
| `cross-spawn` | `7.1.2` via `overrides` | GHSA-ghv9-86vm-4v8m / m6qr / w3gc | Critical | Dev (`eslint`) | **Resolved** |
| `minimatch` / `@typescript-eslint/*` | `eslint@9.39.5` toolchain | 7 moderate advisories | Moderate | **Dev only** | Accepted for now (does not ship to production; requires ESLint major upgrade) |

## 5. NOT verified locally (and what is missing)

| Area | Status | What is missing |
|---|---|---|
| Real Supabase Auth (JWT signing, SMTP e-mail delivery, verification/recovery links, session refresh) | **NOT TESTED** | Isolated staging Supabase project with SMTP |
| Real Administrator TOTP MFA (QR enrolment, 6-digit code verification, real `amr` step-up) | **NOT TESTED** | Isolated staging Supabase project with TOTP enabled (only AAL1/AAL2 gating and `/admin-mfa` render were tested via mock) |
| Real Supabase Storage (`payment-proofs` bucket privacy, 60-second signed URLs, anon denial) | **NOT TESTED** | Real Supabase Storage (only migration 007 SQL, magic-byte/size validation, and route logic against mock Storage were tested) |
| Real Hosted Supabase RLS | **Local PG 17 only** | Staging Supabase project (RLS & privileges verified on local PostgreSQL 17 with Supabase role shim) |
| Real Stripe test-mode Checkout & webhook delivery/replay | **NOT TESTED** | Stripe test keys + `stripe listen` (signature verification and event handling tested with generated signatures) |
| Full browser E2E (signup → e-mail → cart → JazzCash upload → admin verify) | **NOT TESTED** | Real backend; browser suite verified rendering, gating, CSP, mobile overflow, zero hydration errors, and zero API request loops across 11 pages × 2 viewports + admin |
| Visual pixel-diff vs. pre-hardening site | **NOT TESTED** | Pre-hardening backend; only intentional security-driven UI changes were made (listed below) |
| CSP enforcement | **Report-Only** | Staging verification with Stripe/Supabase before switching header from `Content-Security-Policy-Report-Only` to `Content-Security-Policy` |
| Gitleaks | **NOT RUN** | `gitleaks` not installed locally (`secret-scan.mjs` + `scan-build.mjs` ran with positive controls) |

## 6. UI changes (security/functional only — no redesign)
Admin link removed from public navbar; login/signup/modal no longer redirect to admin and show an e-mail-verification message plus a "Forgot password?" link; new pages `/forgot-password`, `/reset-password`, `/admin-mfa`; admin dashboard: "Reset amounts / Clear orders / Delete" removed, payment verify/reject/refund/view-proof actions added, shared-secret login form replaced by a "Sign in" redirect; checkout: real proof upload, corrected messages, toast when cart prices sync with catalog; orders page shows payment status; cart/product ids stabilised; 37 JSX apostrophes/quotes escaped (identical rendering). No colours, fonts, images, layouts, prices or meal schedules were changed.
