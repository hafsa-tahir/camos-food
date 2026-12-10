# Security deployment checklist

**Nothing in this branch has been deployed, merged, pushed, or applied to your live database.** Follow the order below.
Do each step on **staging first** (a second Supabase project + a Vercel preview deployment), then repeat on production.

## 0. Before you start
- [ ] Read `INCIDENT_CONTAINMENT.md` — if you consider the live site exposed today, do **Section A** there first (it is independent of this release).
- [ ] Take a Supabase backup (Database → Backups) and run the read-only pre-flight SQL in `DATABASE_SECURITY_CONFIGURATION.md`. Save the output.
- [ ] Decide the reward questions in `COUPON_AND_REWARD_RULES.md` (the defaults reproduce today's advertised 10 % / 20 %).

## 1. Environment variables (Vercel → Settings → Environment Variables)
| Variable | Required | Notes |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | yes | public |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | yes | public/publishable key |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | **secret**, server only. Rotate it (see §6) |
| `NEXT_PUBLIC_APP_URL` | **yes** | exact production origin, `https://…` (used for e-mail links, redirects and CSRF) |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | optional | leave unset to keep card payments off |
| `ADMIN_SECRET_KEY`, `ADMIN_EMAIL` | **delete** | no longer read by any code |
| `ADMIN_REQUIRE_MFA` | never set in production | ignored in production |

## 2. Supabase configuration (dashboard)
- [ ] Auth → Email: **Confirm email ON**, min password length 8.
- [ ] Auth → SMTP: configure custom SMTP (confirmation / reset mails must be deliverable).
- [ ] Auth → URL Configuration: Site URL = production origin; Redirect URLs include `https://<domain>/auth/callback`.
- [ ] Auth → MFA: TOTP enabled.

## 3. Database migrations (SQL editor, in this order, staging → production)
1. [ ] `004_security_foundation.sql`
2. [ ] `005_financial_core.sql`
3. [ ] `node scripts/generate-catalog-seed.mjs` (only if `menuData.ts` changed) then `006_catalog_seed.sql`
4. [ ] `007_storage_payment_proofs.sql` → confirm bucket `payment-proofs` is **Private**
5. [ ] Spot-check: `SELECT count(*) FROM public.food_items WHERE legacy_slug IS NOT NULL;` (≥ 30) and that prices of existing items did not change.
6. [ ] Customer balances unchanged: compare total with your pre-flight report; `SELECT count(*) FROM public.credit_ledger WHERE type='opening_balance';`

> Order with the app: apply **004–007 first**, then deploy the new app. (The new app needs them; the old app's login/admin cannot be made safe, so keep the window short.)

## 4. Provision the owner administrator
Follow `ADMIN_SECURITY_SETUP.md` §1–§3 on staging and production **before** removing the old admin variables.

## 5. Staging verification (all must pass)
- [ ] Customer: sign up → confirmation e-mail arrives → sign in; wrong password just fails and the **old password still works afterwards**.
- [ ] Duplicate signup with an existing e-mail does not change that user's password.
- [ ] Forgot password → e-mail → `/reset-password` works; link reuse/expiry rejected.
- [ ] `/admin` signed-out → login; as customer → 404; as owner without MFA → `/admin-mfa`; with MFA → dashboard. `curl /api/admin/orders` → 401/403.
- [ ] Place a **COD** order: appears in admin as `cod • pending`; Verify → `verified`; subscription (if any) activates; friend/owner coupon rewards appear **only after** verify.
- [ ] Place a **JazzCash** order with a screenshot: file is in the private bucket; admin "View proof" opens a signed link that expires in ~60 s; Verify needs the amount and a fresh MFA code; Reject releases the coupon/credit.
- [ ] Failed upload (disconnect during upload): cart is **kept**, error shown, retry reuses the same order.
- [ ] Double-click "Place Order" and refresh during checkout: exactly one order.
- [ ] Refund a verified order (admin): reward reversed / credit returned.
- [ ] Coupon: friend 10 %, owner self 20 %, second use rejected, cancelled order frees the code.
- [ ] Credit: cannot exceed balance; balance equals ledger sum:
      `SELECT c.id FROM customers c WHERE c.account_credit <> COALESCE((SELECT sum(amount) FROM credit_ledger l WHERE l.customer_id=c.id),0);` → 0 rows.
- [ ] **Concurrency script** (two terminals / `xargs -P`): fire 10 simultaneous `POST /api/orders` with the **same** coupon from different accounts → exactly one succeeds; fire 10 with the **same** idempotency key → one order.
- [ ] Direct database API as a logged-in customer (`curl $SUPABASE_URL/rest/v1/customers?id=eq.<me> -X PATCH -d '{"account_credit":99999}'`) → `401/403 permission denied`.
- [ ] `npm run typecheck && npm test` green; `node scripts/secret-scan.mjs` clean.
- [ ] Stripe (only if you enable it): test-mode checkout, webhook replay (`stripe events resend`) does not duplicate anything; wrong-amount event is recorded `failed`.
- [ ] Browser console on staging shows **no CSP report-only violations**; then change `Content-Security-Policy-Report-Only` to `Content-Security-Policy` in `next.config.ts` and redeploy.

## 6. Credential rotation (needs your approval; not done automatically)
- [ ] **Supabase service-role key** — rotate (the current key and anon key were displayed in developer tooling while this work was done; treat as exposed). Update Vercel, redeploy.
- [ ] **Old `ADMIN_SECRET_KEY`** — it was an admin password; assume anyone who saw it had admin. Delete the variable; change any account password that equalled it.
- [ ] Stripe keys — rotate only if they were ever real/shared (they are placeholders in `.env.local`).
- [ ] No secrets were found in the git tree or history (`node scripts/secret-scan.mjs`), so **no history rewrite is needed**.

## 7. Go-live ordering
1. Backup → 2. Migrations 004–007 → 3. Provision owner admin (+MFA) → 4. Deploy `security/hardening` (merge by you) → 5. Smoke test §5 on production with a real test order → 6. Remove `ADMIN_SECRET_KEY`/`ADMIN_EMAIL` → 7. Rotate keys → 8. Enforce CSP.

## 8. Rollback
Redeploy the previous Vercel build. Do **not** restore the old RLS policies or `increment_credit` (they are the vulnerabilities). The new schema is additive and compatible with the old app's read paths, but the old login/signup/admin stay unsafe; roll forward when possible.

## 9. Do not change until coordinated
`NEXT_PUBLIC_APP_URL` (breaks e-mail links + CSRF), the `payment-proofs` bucket visibility, `admin_users` rows (lockout), Supabase JWT secret (signs everyone out).

## Release blockers (must be true before merge)
1. Staging verification §5 completed.  2. Owner decisions in `COUPON_AND_REWARD_RULES.md` recorded.  3. SMTP working.  4. Owner admin + MFA proven.  5. `npm audit` high/critical resolved or accepted (see `SECURITY_TEST_REPORT.md`).

