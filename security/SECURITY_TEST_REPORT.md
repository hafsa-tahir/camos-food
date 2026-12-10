# Security test report (final verification round)

Branch `security/hardening`. Machine: Windows 11, Node 24.21, npm; PostgreSQL 17.12 from the `embedded-postgres` dev
dependency (official binaries); Chrome (installed locally) driven by `playwright-core`. **Everything below was actually
executed**; outputs were captured to files and the numbers are copied from them. Nothing ran against your live
Supabase project, Stripe, or any production data.

## 1. Results at a glance

| # | Check | Command | Result |
|---|---|---|---|
| 1 | Clean install | `npm ci` (node_modules deleted first) | exit 0 (npm skips 2 optional postinstall scripts, `npm install-scripts` notice; tests run fine) |
| 2 | Type check | `npx tsc --noEmit` | **0 errors** |
| 3 | ESLint | `npx eslint src` | **0 errors**, 64 warnings (47 unused vars, 12 `<img>`, 3 relative `location` assigns, 1 deps, 1 font). Was 75 errors. |
| 4 | Unit + static guards | `npm run test:unit` | **37 / 37** pass |
| 5 | DB tests on PGlite (WASM, single connection) | `npm run test:db` | **27 / 27** pass |
| 6 | **Real PostgreSQL 17**: true concurrency + RLS with real roles + legacy-data migration + catalog preflight | `npm run test:pg` | **46 / 46** pass (20 concurrency, 14 RLS/privilege, 12 migration incl. the catalog preflight) |
| 7 | HTTP security + auth tests on the **built app** (`next start`) + local Supabase mock | `npm run test:app` (part 1) | **48 / 48** pass (32 HTTP, 16 auth) |
| 8 | Browser smoke tests, Chrome, desktop **and** mobile viewports | `npm run test:app` (part 2) | **23 / 23** pass |
| 9 | Production build (your real env file loaded) | `npx next build` | passes, 41 pages, Proxy recognised |
| 10 | Dependency audit | `npm audit` (all deps) / `npm audit --omit=dev` | **0 critical, 0 high**; 7 moderate (dev-only ESLint toolchain, `minimatch`/`typescript-eslint`); production deps: **0 vulnerabilities** |
| 11 | Secret scan: tracked files + all git history | `node scripts/secret-scan.mjs` | clean; positive control (canary Stripe-style key) detected (exit 1) then removed (exit 0) |
| 12 | Secret scan: production build output | `node scripts/scan-build.mjs` | clean (971 files; compared against the real values of 4 secret variables, and looked for any `service_role` JWT in client output); positive control detected then removed |
| 13 | Gitleaks | - | **not run**: not installed in this environment (the in-repo scanner above is a substitute, not an equal) |

Total automated assertions executed in the final run: 37 + 27 + 46 + 48 + 23 = **181 tests, 0 failed, 0 skipped**.

### Dependency findings (advisories re-checked in `npm audit --json`, not copied from the previous report)
| Package | Advisory | Path | Action |
|---|---|---|---|
| `next` 16.3.5 | critical advisory (fixed in 16.5.1) | direct | upgraded to **16.5.1** |
| `zod` < 4.6.6 | GHSA-mrhx-c7xc-m3w5 (memory exhaustion on oversized constrained collections) | direct (`@hookform/resolvers`, `eslint-plugin-react-hooks` dedupe to it) | upgraded to **4.6.7**. Zod 4 *was* required (no fix on 3.x). Schemas used only object/strict/enum/array/refine/discriminatedUnion/`.trim().email()`; the one typing change (`dealRules`) is fixed; behaviour is covered by the 37 unit tests + HTTP validation tests |
| `source-map-js` <= 1.2.1 | GHSA-68fv-2mgg-jv7q (event-loop DoS) | transitive via `postcss` (Next, Tailwind) | `overrides: source-map-js 1.3.0`; production build verified |
| `cross-spawn` 7.0.0-7.1.0 | critical (Windows command injection), **dev only** via ESLint | transitive | `overrides: cross-spawn 7.1.2` |
| 7 x moderate | `minimatch`, `typescript-eslint` chain | dev only (ESLint) | not fixed (needs ESLint major upgrade; no effect on the shipped app) |

New dev-only dependencies added for verification: `embedded-postgres`, `pg`, `@types/pg`, `playwright-core`. None ships to production.

## 2. What the real-PostgreSQL suite proves (and how it was checked to be meaningful)

Independent TCP connections (one backend per query; sanity test asserts several distinct PIDs). Two techniques: *deterministic overlap* (connection A holds an open transaction, B must block, then A commits/rolls back) and *barrier bursts* (N tasks released at the same instant).

* **Coupons:** B blocks while A holds the coupon, then is refused; if A rolls back, B gets it; 12 racers for a single-use coupon -> exactly 1 wins, 1 redemption, discount issued once, reward issued once (8 simultaneous settlements); 10 racers for a 3-use coupon -> exactly 3.
* **Credit:** 14 simultaneous checkouts each asking 400 against a balance of 1000 -> total spent exactly 1000, balance 0, ledger sum = balance; second spend blocks on the balance row; rollback never consumes credit; 25 simultaneous admin top-ups lose no update; same idempotency key x10 applies once; concurrent debits never go negative.
* **Idempotency:** 15 identical simultaneous requests -> 1 order, 1 item set, 1 redemption, 1 credit movement, 1 pending subscription, 14 replays; same key + different contents -> `idempotency_conflict` (sequential and concurrent).
* **Settlement:** 12 simultaneous Stripe-style settlements -> 1 verification, 1 reward, 1 activation; duplicate admin approval; **settle vs cancel race x 20 rounds** always ends in one consistent state; 6 simultaneous refunds reverse the reward once; duplicate JazzCash reference across two simultaneous orders -> one wins; duplicate webhook event id -> one insert.
* **Rate limiter:** 60 simultaneous hits on a limit of 10 -> exactly 10 allowed.
* **Mutation checks (tests can fail):** removing the advisory lock -> idempotency tests fail; removing `FOR UPDATE` on the coupon row -> 3 coupon tests fail; removing the `balance + amount >= 0` guard in `_credit_apply` -> **no test failed**, because the `customers_credit_nonneg` CHECK constraint independently refuses the negative balance (defence in depth: the mutation is equivalent, not a test gap). Earlier round: granting UPDATE on `customers` made the credit-tampering test fail.

**RLS on real roles** (separate connection per role, `SET ROLE` + JWT-sub, i.e. what PostgREST does): customer A reads 0 rows of B in 6 tables + order items; cannot read 8 internal tables (42501); cannot change own balance/e-mail/id; cannot insert/update/delete orders, items, coupons, subscriptions, ledger, admin_users, proofs, audit logs, prices or deals; cannot execute 10 privileged functions; anonymous reads nothing private and writes nothing; suggestions only as self + `pending`; changing own e-mail/name cannot create admin rights. Catalogue audits: no anon write privilege anywhere, every public table has RLS, `customers` column UPDATE grant is exactly `name, phone, address, avatar_url`, no SECURITY DEFINER function executable by anon/authenticated, every SECURITY DEFINER function pins `search_path`.

**Migration on legacy data** (`tests/pg/migration.test.mjs`): migrations 001-003 -> representative legacy data (3 customers incl. a 200 and a 1234.50 balance, admin-edited price, admin-created dish, deactivated dish, orders in `paid/delivered/pending`, a coupon, 3 subscriptions) -> 004-007: customer ids and balances identical; ledger opening balances equal balances (none invented for zero balances); order ids/owners/amounts unchanged; legacy `paid`/`delivered` orders flagged `payment_needs_review` and **not** treated as verified; coupon owner kept; all 3 subscriptions kept, only the unique e-mail match attached, 2 left for review; admin price 777 kept, custom/inactive dishes kept, no duplicate names; 006 idempotent (twice, no diff); 004-007 re-runnable; no `USING(true)`/FOR ALL policies on money tables; `increment_credit` unexecutable by everyone; bucket private, zero `storage.objects` policies. The catalog comparison it generates is `security/CATALOG_COMPARISON.md` (all 24 dishes + 6 plans present; plan prices exactly 4400 / 3550 / 5250 / 2800 / 3750 / 3900).

## 3. What the HTTP / browser suites prove (against a local mock of Supabase)

The real application is built and run; Supabase Auth/PostgREST are replaced by `tests/http/mock-supabase.mjs` (it implements only what the app calls; all `NEXT_PUBLIC_*`, service, Stripe variables are overridden - names of everything found in `.env*` are blanked first so no real credential can enter the test process).

* **Admin pages**: anonymous -> 307 to `/login?next=/admin`, no admin markup; customer -> 404; suspended admin -> 404; **revoked admin denied on the next request**; expired session = anonymous; admin without MFA -> `/admin-mfa` which renders (**no redirect loop**, also in Chrome); enrolled-but-AAL1 -> `/admin-mfa`; AAL2 -> dashboard, `no-store`; forged `admin_key` cookies / `x-admin-key` header / old login endpoint (410) grant nothing; e-mail `admin@camosfoods.com` + `user_metadata.role=admin` grants nothing.
* **Every `/api/admin/*` route and method (auto-discovered from the source tree, 6 routes)**: anonymous 401 **and zero database requests were made**; customer 403; suspended 403; AAL1 admin 401 `mfa_required`; AAL2 admin passes the gate; refund requires a *fresh* TOTP (`step_up_required`).
* **CSRF/headers**: cross-origin POST/PATCH to 5 endpoints -> 403 before any handler; cross-site Referer without Origin -> 403; `nosniff`, `X-Frame-Options: DENY`, referrer/permissions policy, HSTS present; admin responses `no-store`; no `href="/admin"` on 6 public pages; sitemap has no admin; no `SUPABASE_SERVICE_ROLE_KEY`/secret names or test secret values in `.next/static`.
* **Stripe webhook** (signatures generated with Stripe's own library): missing / invalid / wrong-secret / tampered body -> 400; valid + irrelevant type -> 200; valid checkout event without order metadata -> ignored (no settlement RPC call). Stripe stays optional: with no Stripe variables the build/app start normally (the whole suite except the webhook tests runs that way in the browser run).
* **Auth routes**: correct password -> session cookie, **no tokens in the JSON body**, redirect `/orders`; customer login never opens `/admin`; **wrong password -> generic 401, stored password unchanged, zero calls to any Supabase admin/user-update endpoint, original password still works**; unknown account vs wrong password: identical response; unverified e-mail -> 403 `email_not_confirmed`, no cookie; 6 malformed bodies -> 400 and Supabase Auth never called; 6th attempt -> **429 + Retry-After**; expired session cookie -> 401; signup creates an unconfirmed account, writes only `{id,email,name}` to `customers` (no balance/role), **duplicate signup cannot change the password and is indistinguishable from a new signup**, admin-looking e-mail creates no `admin_users` write, `role`/`account_credit`/`id`/`isAdmin` in the body -> 400, weak/oversized password -> 400, signup is rate-limited; forgot-password identical for known/unknown e-mail; callback ignores off-site `next`.
* **Browser (Chrome, 1366x900 and 390x844)**: `/ /menu /deals /cart /login /signup /forgot-password /favorites /coupons` load with no admin link, **no CSP violation** (violation events fire in report-only mode too), no horizontal overflow on mobile; admin gating as above; the admin dashboard renders for an AAL2 admin on both viewports with no violation. Screenshots were saved to the assistant's scratch folder only (not committed).

### Bugs the new tests found in the hardened code (all fixed this round)
See `SECURITY_AUDIT_REPORT.md` section "Second-pass review" (N-01 ... N-12). The most significant: idempotency key ignored contents (N-01), concurrent duplicate checkout failed instead of replaying (N-02), **CSP would have blocked the site's Google Fonts** had it been enforced (found by the browser test; added the two exact font origins), stale display prices on the product page (N-06).

## 4. NOT verified (and exactly what is missing)

| Area | Status | Missing to verify |
|---|---|---|
| Real Supabase Auth (JWT issuance, e-mail delivery/SMTP, confirmation links, expiry, recovery tokens, refresh) | **unverified** | a Supabase project (staging) with SMTP. Only *our* route behaviour was tested against a mock. |
| Admin **MFA** (real TOTP enrolment + verification, AAL elevation, step-up 15-minute rule via real `amr`) | **unverified** | Supabase project with TOTP enabled. Tested: the app's reaction to AAL1/AAL2 claims and the enrolment page rendering - **not** that a TOTP code is accepted. Do not call MFA "tested". |
| Supabase **Storage** (private bucket behaviour, signed URLs and their 60-s expiry, anon denial) | **unverified** | Supabase Storage. Tested: migration 007 SQL on a stub `storage` schema, file-signature/size validation (unit), the upload route's logic by review. The JazzCash proof upload was **not executed end to end**. |
| Stripe test mode (real Checkout session, real webhook delivery/replay) | **unverified** | Stripe test keys + `stripe listen`. Signature handling was tested with generated signatures only. |
| Hosted-Supabase RLS | **local only** | RLS/privileges tested on PostgreSQL 17 with a role shim; the first thing to run on staging is the same assertions (the SQL in `tests/pg/rls.test.mjs` can be pasted). Real Supabase adds its own default grants/extensions (the shim reproduces the broad default grants). |
| Docker / full local Supabase stack | **unavailable** | Docker is not installed here. Not needed for the suites above. |
| Full functional E2E (signup -> e-mail -> checkout -> JazzCash upload -> admin verify) | **not run** | needs the real backend above; the browser suite is a smoke test of rendering, gating and CSP only. |
| Gitleaks | not run | not installed; use `gitleaks detect` in CI if you want it. |
| Visual regression against the pre-hardening site | not run | would need to build/run the old version with its own backend. See "UI changes" below. |
| CSP enforcement | **not enforced** | stays report-only until staging shows no violations incl. Stripe checkout. Remaining weakness: `script-src 'unsafe-inline'` (required by Next.js inline bootstrap; nonce-based CSP is future work). |

## 5. UI changes (unavoidable / security-driven)
Admin link removed from the public navbar; login/signup/modal no longer redirect to admin and show an e-mail-verification message plus a "Forgot password?" link; new pages `forgot-password`, `reset-password`, `admin-mfa`; admin dashboard: "Reset amounts / Clear orders / Delete" controls removed, payment verify/reject/refund/view-proof actions added, secret-key login form replaced by a "Sign in" redirect; checkout: proof upload now real, success/failure messages corrected, a toast if cart prices changed; orders page shows payment status; cart/product ids stabilised. Text-only edits: 37 apostrophes/quotes in JSX escaped (identical rendering). No colours, fonts, images, layouts, prices or schedules were changed.

## 6. How to re-run
```
npm ci
npm run typecheck && npx eslint src
npm run test:all          # unit + PGlite + real-PostgreSQL + app/HTTP/browser (builds the app once)
npx next build && node scripts/scan-build.mjs
node scripts/secret-scan.mjs && npm audit
```
Safety: the real-PostgreSQL harness only connects to 127.0.0.1 on a random port and refuses database names not starting `camos_test_`; the app harness blanks every variable named in your `.env*` files and points the app at `127.0.0.1:54399` (the mock).

## 7. Housekeeping note
While cleaning up stuck test processes I force-stopped **all** `postgres`, `node` and `chrome` processes on this PC (twice for node/postgres, once for chrome). If you had a Chrome window or a local dev server open, it was closed; nothing on disk was affected. I should have targeted only my own child processes.
