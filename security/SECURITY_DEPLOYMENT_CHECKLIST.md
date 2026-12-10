# Owner checklist: from this branch to a safe production release

**Nothing in `security/hardening` has been merged, pushed, deployed, or applied to your live database or Supabase
settings.** Everything below is for you to do (or approve). Do each numbered step on **staging first**
(a second, empty Supabase project + a Vercel *preview* deployment), then repeat on production.

Legend: **[BEFORE]** must be finished before production deployment. **[AFTER]** can safely happen later.

---

## 1. [BEFORE] Back up Supabase
1. Supabase dashboard → *Database → Backups*: confirm a daily backup exists, then take a manual one (Pro plans) or run
   `pg_dump` with the connection string from *Project Settings → Database* (use the pooler/direct string; keep the
   file private, it contains customer data and balances).
2. Run the read-only pre-flight SQL in `DATABASE_SECURITY_CONFIGURATION.md` (record counts, credit totals, order/payment
   status report, coupon integrity, subscription ownership, existing grants/policies) and **save the output**. You will
   compare against it after migration.
3. Also export the three tables that matter most as CSV from the table editor: `customers`, `orders`, `coupons`.

## 2. [BEFORE] Create / start an isolated testing environment
* **Cheapest:** create a second free Supabase project "camos-staging". Re-create the schema by running
  `001_initial_schema.sql`, `002_functions.sql`, `003_add_weekly_subscriptions.sql` in the SQL editor.
  (Better: restore your production backup into it, so you test against realistic data. Staging must **not** share
  the production keys.)
* **Local engine tests (no Supabase needed, free):** `npm ci`, then `npm run test:all`.
  These start a throw-away PostgreSQL from the `embedded-postgres` dev dependency and a local mock of Supabase.
  They cannot touch production (see the safety guards in `tests/pg/pgenv.mjs` and `tests/http/stack.mjs`).
* **Full local Supabase stack** (optional, needs Docker Desktop): `npx supabase start`. This is the only way to
  test real GoTrue (e-mail, TOTP) and Storage locally. It was **not available** in the environment where this
  branch was built.
* Vercel: connect the branch as a **Preview** deployment with the *staging* Supabase variables.

## 3. [BEFORE] Test the migrations on staging
In the SQL editor of the **staging** project, in this order: `004_security_foundation.sql`, `005_financial_core.sql`,
then (see §3a) `006_catalog_seed.sql`, then `007_storage_payment_proofs.sql`, then `008_review_followups.sql`, then
`009_approved_reward_rules.sql`. Each file is re-runnable.
Then verify (all must hold):
* `SELECT count(*) FROM public.customers;` equals the pre-flight count; customer ids unchanged.
* Credit total unchanged: `SELECT sum(account_credit) FROM customers;` equals pre-flight, and
  `SELECT c.id FROM customers c WHERE c.account_credit <> COALESCE((SELECT sum(amount) FROM credit_ledger l WHERE l.customer_id=c.id),0);` returns **0 rows**.
* `SELECT payment_status, count(*) FROM orders GROUP BY 1;` Old "paid/confirmed/..." orders show `payment_needs_review = true`
  (they are **not** assumed to be genuinely paid; review them in the admin or with SQL).
* `SELECT * FROM weekly_subscriptions_needing_review;` list of subscriptions with no unique matching customer (kept, not deleted).
* `SELECT id, public FROM storage.buckets WHERE id='payment-proofs';` → `public = false`.

### 3a. Catalog (migration 006) - read this before running it
The checkout now prices every item from the database. `006` only **adds** missing in-code dishes/plans and attaches a
stable `legacy_slug` to rows whose **name matches exactly**; it never changes an existing price, description, image
or status. Two risks you must check by eye with the read-only query in `scripts/catalog-preflight.sql` (run it in the SQL editor **after 004 and 005 and before 006**; it only SELECTs):
1. A dish you **deleted** on purpose would be re-inserted. 2. A dish you **renamed** would not match and would be
duplicated. The preflight query lists exactly what 006 would insert. Remove those rows from `006` (or rename in the DB)
before running it. `security/CATALOG_COMPARISON.md` shows the comparison for a *test* database.

## 4. [BEFORE] Rotate exposed credentials
Follow `CREDENTIAL_ROTATION_PLAN.md` (the legacy service-role key and the old shared admin password were visible in
the AI tool transcript). Do this **together with** the Vercel update in step 5 so the site never runs with a
half-rotated set of keys. Decide Option A (new API keys, no logout) or B (JWT secret rotation, logs everyone out).

## 5. [BEFORE] Update Vercel configuration
Project → Settings → Environment Variables (Production **and** Preview):

| Variable | Action |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | keep |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | keep, or the new publishable key if you chose rotation Option A |
| `SUPABASE_SERVICE_ROLE_KEY` | **new** secret (mark *Sensitive*) |
| `NEXT_PUBLIC_APP_URL` | **new, required**: exact origin, e.g. `https://www.camosfoods.com` (used for e-mail links, redirects and CSRF) |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | only if you enable cards; otherwise leave **unset** (cards simply stay off) |
| `ADMIN_SECRET_KEY`, `ADMIN_EMAIL` | **delete** (after step 6 works) |
| `ADMIN_REQUIRE_MFA` | never set (ignored in production) |

`NEXT_PUBLIC_*` values are compiled into the site, so a **redeploy** is required after changing them.

## 6. [BEFORE] Securely provision the initial administrator (`ADMIN_SECURITY_SETUP.md` §1-§3)
1. Your own customer account must already exist and have a **confirmed e-mail**. Find its UUID in
   *Authentication → Users* (the `User UID` column, not the e-mail).
2. In the SQL editor (this is the only place `admin_users` can be written):
   `INSERT INTO public.admin_users (user_id, role) VALUES ('<your-uuid>', 'owner');`
3. Never provision admins from the app or from a public endpoint (none exists).

## 7. [BEFORE] Enrol administrator MFA (TOTP)
1. Supabase → *Authentication → Sign In / Providers (MFA)*: ensure **TOTP is enabled**.
2. Sign in on the site with the admin account and open `/admin`: you are sent to `/admin-mfa`, which shows a QR code
   (first time) - scan it with an authenticator app, enter the 6-digit code. You are then in the dashboard.
3. Save the recovery procedure: if the phone is lost, an owner removes the factor in *Authentication → Users → (user) →
   MFA* and re-enrols. Keep a second owner account (also in `admin_users`) as a break-glass.
4. This flow has only been verified with a **mock** (redirects, gating, no loops). Real TOTP must be proven on staging.

## 8. [BEFORE] Configure e-mail verification
Supabase → *Authentication → Sign In / Providers → Email*: **Confirm email = ON**, minimum password length 8.
*Authentication → SMTP Settings*: configure a custom SMTP provider (the built-in sender is rate-limited and not for
production). Send yourself a test sign-up and confirm the e-mail arrives and the link works. Do **not** switch
confirmation off to make testing easier.

## 9. [BEFORE] Configure authentication redirect URLs
*Authentication → URL Configuration*: **Site URL** = your production origin. **Redirect URLs**: add
`https://<your-domain>/auth/callback` (and the staging equivalent on the staging project). Remove wildcards you do not need.

## 10. [BEFORE] Configure & verify private payment-proof storage
Run `007_storage_payment_proofs.sql`, then run read-only `scripts/storage-policy-preflight.sql` in the SQL Editor.
Confirm `payment-proofs` is **Private** AND that **no broad `storage.objects` policy** (even one that does not name
`payment-proofs`) can match it. Do not delete unrelated bucket policies — scope them to their own `bucket_id`.
On staging, verify all 7 checks: anonymous access denied, customer direct Storage access denied, cross-customer access
denied, unauthorized signed-URL generation denied, server-mediated proof upload succeeds, authorized admin signed URL
succeeds, and the signed URL expires after 60 seconds.
Retention: delete proofs after the dispute window (e.g. 90 days) with a manual SQL + storage clean-up; abandoned
uploads (an upload whose database registration failed is deleted immediately by the app) can be audited with
`SELECT name FROM storage.objects WHERE bucket_id='payment-proofs' AND name NOT IN (SELECT storage_path FROM payment_proofs);`.

## 11. [BEFORE] Confirm legacy-balance & expiration edge cases
The 9 core coupon & reward business rules are **approved and implemented** (`COUPON_AND_REWARD_RULES.md`). Before running
`009_approved_reward_rules.sql` on production, confirm the two edge-case policies documented there (90-day opening lot
from migration timestamp for legacy balances, and non-restoration of credits that expired while an order was pending).

## 12. [BEFORE] Final staging verification
Run `npm run test:all` locally (must be green), then on the staging deployment check (the list in
`SECURITY_TEST_REPORT.md` "Still to be proven on staging"). Minimum:
* sign-up → e-mail → sign-in; wrong password leaves the old password working; duplicate sign-up changes nothing;
* forgot-password → e-mail → reset;
* COD order, JazzCash order with screenshot, double-click checkout = one order;
* admin: anonymous/customer blocked, MFA enrolment, verify/reject/refund, view proof (signed link expires);
* two accounts racing for one coupon (two browsers, same second) → exactly one wins;
* direct API as a customer cannot change credit/orders (`curl` examples in `DATABASE_SECURITY_CONFIGURATION.md`);
* browser console has **no CSP report-only violations**.
* Stripe only if enabled: test-mode checkout + `stripe events resend` replay.

## 13. [BEFORE] Safely apply production migrations
1. Backup (step 1) done minutes ago.  2. Quiet hour.  3. SQL editor, in order: `004` → `005` → `006` (checked, §3a) → `007` (verify with `scripts/storage-policy-preflight.sql`) → `008` → `009`.
4. Run the same verification queries as §3 and compare to the pre-flight output.
5. Migration failure? Each file is one logical unit; fix the error and re-run it (they are re-runnable). Do **not**
   restore the old policies or `increment_credit` (those are the vulnerabilities); roll forward instead.

## 14. [BEFORE] Deploy the hardened application
Merge `security/hardening` yourself (nothing was merged for you) → Vercel builds → promote. Apply the migrations first,
deploy second (the new app needs the new tables/functions; the menu API returns 503 until `006` has run).
After it is live: delete `ADMIN_SECRET_KEY` / `ADMIN_EMAIL`, then do the key rotation from step 4 if not yet done.

## 15. [BEFORE] Verify that the old insecure endpoints are dead
From any terminal (replace the domain; no secrets needed):
```
curl -i -X POST https://<domain>/api/auth/admin-login -H "content-type: application/json" -d "{\"password\":\"x\"}"   # expect 410
curl -i https://<domain>/api/admin/orders                                   # expect 401
curl -i https://<domain>/api/admin/orders -H "x-admin-key: anything"        # expect 401
curl -i https://<domain>/api/admin/orders -H "cookie: admin_key=anything"   # expect 401
curl -i https://<domain>/admin                                              # expect 307 -> /login?next=/admin
curl -i -X POST https://<domain>/api/orders -H "origin: https://evil.example" -H "content-type: application/json" -d "{}"  # expect 403
curl -s "https://<project>.supabase.co/rest/v1/rpc/increment_credit" -H "apikey: <anon key>" -H "content-type: application/json" -d "{\"customer_id\":\"00000000-0000-0000-0000-000000000000\",\"amount\":1}"   # expect an error (permission denied), never success
```
Also confirm the old service-role key is dead (`CREDENTIAL_ROTATION_PLAN.md` §5).

---

## What can safely wait until AFTER go-live
* Enforce CSP: after a week on staging/production with **no** report-only violations, rename the header
  `Content-Security-Policy-Report-Only` → `Content-Security-Policy` in `next.config.ts` (see `SECURITY_TEST_REPORT.md`
  for what is and is not verified, and the `'unsafe-inline'` caveat).
* Dependabot / action pinning by commit SHA; GitHub branch protection.
* Pager UI for admin orders (API is paginated, UI shows first 50).
* Removing the now-disabled `increment_credit` function in a later migration; validating the `NOT VALID` constraints
  after reviewing the integrity report; deleting old payment proofs per your retention policy.

## Release blockers (all must be true before merging)
1. Staging verification (step 12) completed, including **real** e-mail, TOTP and Storage behaviour.
2. Owner reward decisions recorded (step 11).
3. Migration 006 preflight reviewed (step 3a).
4. Credential rotation done or consciously scheduled (step 4).
5. Owner admin + MFA proven on production before removing the old admin variables.
