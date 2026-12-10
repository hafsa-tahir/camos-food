# Database security configuration

All database work is **additive**. Nothing here drops tables, deletes customers/orders, resets balances or runs `supabase db reset`.

## Migrations (apply in this order, on STAGING first)

| File | What it does |
|---|---|
| `004_security_foundation.sql` | `admin_users`, `admin_audit_logs` (append-only), `rate_limit_counters` + `rate_limit_hit()`, **disables `increment_credit()`**, replaces over-broad RLS policies, revokes table/column privileges, makes `weekly_subscriptions` private + owned, adds NOT VALID integrity constraints, fixes contradictory `NOT NULL` + `ON DELETE SET NULL` FKs. |
| `005_financial_core.sql` | `credit_ledger` (+ opening balances), `coupon_redemptions`, `payment_transactions`, `payment_proofs`, `webhook_events`, `order_status_history`, payment/fulfilment columns on `orders` (legacy rows flagged `payment_needs_review`), and the service-role-only functions `create_order_secure`, `settle_order_payment`, `cancel_order_unpaid`, `refund_order`, `mark_proof_submitted`, `set_fulfilment_status`, `admin_adjust_credit`. |
| `006_catalog_seed.sql` | Generated from the in-repo catalog (`node scripts/generate-catalog-seed.mjs`). Gives every dish/plan a stable `legacy_slug`. **Never overwrites** existing rows' price/description/status (admin edits win); only inserts missing items. Run `scripts/catalog-preflight.sql` (read-only) first to review what would be inserted. |
| `007_storage_payment_proofs.sql` | Creates the **private** `payment-proofs` bucket (no storage policies = no direct client access). Run read-only `scripts/storage-policy-preflight.sql` to verify no broad `storage.objects` policy exposes this bucket. |
| `008_review_followups.sql` | Two-step refund lifecycle (`refund_pending` + `payment_refunds` + `request_refund` / `complete_refund`), atomic proof registration (`register_payment_proof`), atomic coupon creation (`create_coupon_secure`), and atomic webhook claiming (`claim_webhook_event`). |
| `009_approved_reward_rules.sql` | Owner-approved reward rules: strictly prohibits self-redemption in PostgreSQL, introduces `credit_lots` & `credit_allocations` for individual 90-day expiration and FIFO spending, idempotent `reconcile_expired_credits()`, lot-aware cancellation/refund handling, and idempotent legacy opening-lot backfill. |

> 006 must be applied **before** the new app version goes live: the menu API now reads only the database (no in-code fallback), and checkout prices only database products.

## What changed in access control

| Table | Before | After |
|---|---|---|
| `customers` | `FOR ALL` own row (customer could edit `account_credit`) | SELECT own; UPDATE only columns `name, phone, address, avatar_url`; no INSERT/DELETE |
| `orders`, `order_items` | `FOR ALL` own orders (customer could mark paid / change totals) | SELECT own only; all writes via service-role functions |
| `coupons` | customer INSERT own (arbitrary %, rewards) | SELECT own only; created server-side |
| `weekly_subscriptions` | `FOR ALL USING (TRUE)` (world readable/writable) | SELECT where `customer_id = auth.uid()`; no anon access |
| `food_items` | suggestion INSERT with any `submitted_by` | INSERT only `status='pending'`, `submitted_by = auth.uid()`, limited columns; public read of `active` only |
| `diet_profiles`, `daily_meal_logs` | `FOR ALL` own | own rows, `WITH CHECK` prevents re-pointing ownership |
| `admin_users`, `admin_audit_logs`, `credit_ledger`*, `coupon_redemptions`, `payment_*`, `webhook_events`, `order_status_history`, `rate_limit_counters` | n/a | RLS on, **all privileges revoked** from `anon`/`authenticated` (*ledger: customer may SELECT own rows) |

### Functions
All new write functions are `SECURITY DEFINER`, `SET search_path = public, pg_temp`, schema-qualified, and
`REVOKE ALL … FROM PUBLIC, anon, authenticated; GRANT EXECUTE … TO service_role`. Trigger functions in `public` (including `audit_admin_users_change`) also have EXECUTE revoked from `PUBLIC, anon, authenticated`. `increment_credit()` is neutralised
(raises) and has **all** execute rights revoked, including `service_role`.

## Required pre-flight on production (read-only; run in SQL editor, save the output)

```sql
-- 1) row counts
SELECT 'customers' t, count(*) FROM public.customers UNION ALL SELECT 'orders', count(*) FROM public.orders
UNION ALL SELECT 'order_items', count(*) FROM public.order_items UNION ALL SELECT 'coupons', count(*) FROM public.coupons
UNION ALL SELECT 'weekly_subscriptions', count(*) FROM public.weekly_subscriptions UNION ALL SELECT 'food_items', count(*) FROM public.food_items;
-- 2) financial balances (keep this!)
SELECT id, email, account_credit FROM public.customers WHERE account_credit <> 0 ORDER BY account_credit DESC;
SELECT sum(account_credit) AS total_outstanding_credit FROM public.customers;
-- 3) orders marked paid without a payment record (will be flagged payment_needs_review)
SELECT status, count(*), sum(total) FROM public.orders GROUP BY status;
-- 4) coupon integrity
SELECT code, owner_id, times_used, max_uses, is_active FROM public.coupons WHERE times_used > max_uses OR times_used < 0;
-- 5) subscriptions that cannot be attached to a customer
SELECT id, user_name, email, package_plan FROM public.weekly_subscriptions;
-- 6) current policies and function grants
SELECT tablename, policyname, cmd, qual FROM pg_policies WHERE schemaname='public' ORDER BY 1,2;
SELECT p.proname, pg_get_userbyid(p.proowner) owner, p.prosecdef AS security_definer, p.proacl
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public';
-- 7) constraints that will be added NOT VALID: find existing violators before VALIDATE
SELECT 'negative price' issue, id FROM public.food_items WHERE price < 0
UNION ALL SELECT 'negative total', id FROM public.orders WHERE total < 0 OR subtotal < 0
UNION ALL SELECT 'bad qty', id FROM public.order_items WHERE quantity <= 0
UNION ALL SELECT 'negative credit', id FROM public.customers WHERE account_credit < 0
UNION ALL SELECT 'times_used > max_uses', id FROM public.coupons WHERE times_used > max_uses;
```
Fix or document any rows returned, then (optionally, later) validate the constraints:
`ALTER TABLE public.orders VALIDATE CONSTRAINT orders_total_nonneg;` etc.

## Backups
Supabase Dashboard → Database → **Backups** (daily on Pro; take a manual one / use `pg_dump` from a trusted machine) **before** applying 004–007.
Keep the 5 saved read-only reports above.

## Rollback / forward recovery
The migrations are additive. If the app misbehaves, **roll back the application deploy** (Vercel → Deployments → Promote previous); the new columns/tables are harmless to the old code **except** that the old code needs the old, permissive policies and `increment_credit()` — do **not** restore those (they are the vulnerabilities). Prefer forward fixes. A tested emergency path for the old Stripe webhook is not provided because the old webhook is the vulnerable one.

## Manual Supabase dashboard steps
1. Authentication → **Providers → Email**: keep **"Confirm email" ON**. Min password length ≥ 8.
2. Authentication → **SMTP Settings**: the built-in mailer is heavily rate-limited; configure a custom SMTP (any provider, including a free tier) so confirmation and password-reset e-mails reliably arrive.
3. Authentication → **URL Configuration**: Site URL = your production origin; add `https://<your-domain>/auth/callback` to Redirect URLs (and your staging URL).
4. Authentication → **Multi-Factor**: ensure TOTP is enabled.
5. Authentication → **Rate Limits**: keep Supabase's defaults; the app adds its own database-backed limits on top.
6. Storage: after `007`, run read-only `scripts/storage-policy-preflight.sql` in the SQL Editor and verify:
   - `payment-proofs` shows `public = false`;
   - **zero** broad `storage.objects` policies lack a `bucket_id` guard (do not delete unrelated bucket policies — scope them to their own `bucket_id`);
   - on staging, confirm: anonymous access denied, customer direct Storage access denied, cross-customer access denied, unauthorized signed-URL generation denied, server-mediated upload succeeds, authorized admin signed URL succeeds and expires after 60 s.
7. Database → **Roles/Settings**: nothing to change.

