# Immediate incident containment plan (live site)

The code on `main` had a customer **account-takeover** flaw (failed login rewrote the account's password), a
**self-service credit** flaw (`increment_credit`, writable `customers.account_credit`) and **world-readable/writable
subscriptions**. Treat the live system as potentially exposed **until the hardening release is deployed**.
We do **not** know that anyone exploited these. Do not delete evidence; export logs first.

## A. Contain today (before the full release) — owner-approved, in this order

1. **Preserve evidence**: Supabase → Logs (API, Auth, Postgres) → export the last 30+ days; Vercel → Logs → export. Take a database backup.
2. **Lock the dangerous function** (SQL editor):
   ```sql
   REVOKE ALL ON FUNCTION public.increment_credit(uuid, numeric) FROM PUBLIC, anon, authenticated;
   ```
   (`increment_credit` was callable by any visitor: `POST /rest/v1/rpc/increment_credit`.) If your old Stripe webhook is unused this is safe; Stripe is not active on this site.
3. **Close the unsafe table policies** (SQL editor) — minimal, reversible, no data touched:
   ```sql
   DROP POLICY IF EXISTS "weekly_subscriptions_all" ON public.weekly_subscriptions;
   DROP POLICY IF EXISTS "coupons_insert_own" ON public.coupons;
   REVOKE UPDATE ON public.customers FROM authenticated, anon;
   GRANT UPDATE (name, phone, address, avatar_url) ON public.customers TO authenticated;  -- profile edits keep working
   REVOKE INSERT, UPDATE, DELETE ON public.orders, public.order_items FROM authenticated, anon;
   ```
   Then apply the full migrations 004–007 as soon as staging verification passes.
4. **Admin access**: change the value of `ADMIN_SECRET_KEY` in Vercel to a new random string and redeploy **or** (better) deploy the hardened release and remove the variable. Anyone who knew the old value had full admin.
5. **Rotate secrets** (see `CREDENTIAL_ROTATION_PLAN.md` for Option A vs Option B): delete `ADMIN_SECRET_KEY`, and — because `.env.local` was read in developer tooling output during development — **rotate the Supabase service-role key** (Option A: create new independent `sb_secret_`/`sb_publishable_` keys, deploy, then disable legacy keys with zero logout; or Option B: rotate the JWT secret, which signs everyone out).
6. **Deploy the hardened release** after staging sign-off (see `SECURITY_DEPLOYMENT_CHECKLIST.md`).

## B. Investigate (read-only SQL)

```sql
-- Unexpected password changes / sign-ins from the takeover bug (Auth logs): look for many failed logins
-- followed by a successful one for the same email, and "user_updated" / "user_recovery_requested" events you did not cause.
-- (Dashboard → Logs → Auth)

-- Unusual balances
SELECT id, email, account_credit, updated_at FROM public.customers WHERE account_credit > 0 ORDER BY account_credit DESC;

-- Coupons: oddly generous or customer-created
SELECT code, owner_id, friend_discount_percent, owner_reward_amount, max_uses, times_used, created_at
FROM public.coupons WHERE friend_discount_percent > 10 OR owner_reward_amount > 20 OR max_uses > 1 ORDER BY created_at DESC;

-- Orders marked paid/confirmed with no external payment evidence
SELECT id, customer_id, status, total, created_at, notes FROM public.orders
WHERE status IN ('paid','confirmed','preparing','delivered') AND (notes IS NULL OR notes NOT ILIKE '%TID%') ORDER BY created_at DESC;

-- Orders whose total is 0 or lower than the sum of their items
SELECT o.id, o.total, o.subtotal, (SELECT sum(price_at_order*quantity) FROM public.order_items i WHERE i.order_id=o.id) items_total
FROM public.orders o WHERE o.total = 0 OR o.total < o.subtotal * 0.5;

-- Exposed subscription records: everything in this table was readable by anyone with the public anon key
SELECT count(*) FROM public.weekly_subscriptions;
```
Remember: while the old policies existed, **anyone with the public anon key** could read all `weekly_subscriptions` (names, phone numbers, e-mails).

## C. If exploitation is confirmed
* Force sign-out of affected users (Auth → Users → Sign out / ban), have them reset their password through the new recovery flow.
* Reverse unauthorised credit with ledger-backed adjustments (`admin_adjust_credit`), never by editing rows.
* Notify affected customers promptly and plainly: what happened, what data (subscriber name/phone/e-mail; accounts), what you did, what they should do (reset password, watch for phishing). Check any legal notification duties that apply to you.
* Keep all exports; write an incident note (timeline, scope, actions).

## D. After containment
Complete the deployment checklist, review audit logs weekly (`admin_audit_logs`), and keep a second owner account with MFA.
