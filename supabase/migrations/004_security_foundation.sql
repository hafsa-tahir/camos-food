-- ============================================================
-- 004_security_foundation.sql
-- Additive security migration for Camo's Food.
--
--   * Trusted admin identity table (admin_users) + immutable audit log
--   * Database-backed rate limiting (rate_limit_counters + rate_limit_hit)
--   * Locks down the unsafe increment_credit() RPC
--   * Replaces over-broad RLS policies, revokes table/column privileges
--   * Makes weekly_subscriptions private and owned by a verified customer
--   * Fixes contradictory NOT NULL + ON DELETE SET NULL foreign keys
--
-- DO NOT run against production until you have followed
-- security/DATABASE_SECURITY_CONFIGURATION.md (backups, reports, ordering).
-- This file never drops tables or deletes customer data.
-- ============================================================

-- ------------------------------------------------------------
-- 0. Helper: add a constraint only if it does not exist yet.
--    Constraints are added NOT VALID so existing rows are never
--    rejected; run the VALIDATE statements from the checklist
--    after reviewing the integrity reports.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._add_constraint_if_missing(p_table regclass, p_name text, p_definition text)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = p_table AND conname = p_name
  ) THEN
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s NOT VALID', p_table, p_name, p_definition);
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public._add_constraint_if_missing(regclass, text, text) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 1. admin_users  (trusted, immutable-identity based authorization)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_users (
  user_id     UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role        TEXT NOT NULL DEFAULT 'administrator' CHECK (role IN ('owner', 'administrator', 'staff')),
  is_active   BOOLEAN NOT NULL DEFAULT TRUE,
  permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
  granted_by  UUID,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.admin_users ENABLE ROW LEVEL SECURITY;
-- No policies on purpose: with RLS enabled and no policy, anon/authenticated see nothing.
REVOKE ALL ON public.admin_users FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 2. admin_audit_logs (append-only)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_audit_logs (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id      UUID,
  action        TEXT NOT NULL,
  resource_type TEXT,
  resource_id   TEXT,
  before_data   JSONB,
  after_data    JSONB,
  request_id    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON public.admin_audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_actor ON public.admin_audit_logs (actor_id);

ALTER TABLE public.admin_audit_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_audit_logs FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.prevent_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'admin_audit_logs is append-only';
END;
$$;

DROP TRIGGER IF EXISTS admin_audit_logs_immutable ON public.admin_audit_logs;
CREATE TRIGGER admin_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.admin_audit_logs
  FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_mutation();

-- Every change to admin_users is audited automatically (even SQL-editor changes).
CREATE OR REPLACE FUNCTION public.audit_admin_users_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.admin_audit_logs (actor_id, action, resource_type, resource_id, before_data, after_data)
  VALUES (
    NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid,
    'admin_users.' || lower(TG_OP),
    'admin_users',
    COALESCE(NEW.user_id, OLD.user_id)::text,
    CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END,
    CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END
  );
  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS admin_users_audit ON public.admin_users;
CREATE TRIGGER admin_users_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.admin_users
  FOR EACH ROW EXECUTE FUNCTION public.audit_admin_users_change();

DROP TRIGGER IF EXISTS admin_users_updated_at ON public.admin_users;
CREATE TRIGGER admin_users_updated_at
  BEFORE UPDATE ON public.admin_users
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

-- ------------------------------------------------------------
-- 3. Database-backed rate limiting (works across serverless instances)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.rate_limit_counters (
  key          TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  hits         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_window ON public.rate_limit_counters (window_start);

ALTER TABLE public.rate_limit_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rate_limit_counters FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.rate_limit_hit(p_key TEXT, p_limit INTEGER, p_window_seconds INTEGER)
RETURNS TABLE (allowed BOOLEAN, remaining INTEGER, retry_after INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_window TIMESTAMPTZ;
  v_hits   INTEGER;
BEGIN
  IF p_key IS NULL OR length(p_key) = 0 OR length(p_key) > 300 THEN
    RAISE EXCEPTION 'invalid rate limit key';
  END IF;
  IF p_limit <= 0 OR p_window_seconds <= 0 THEN
    RAISE EXCEPTION 'invalid rate limit parameters';
  END IF;

  v_window := to_timestamp(floor(extract(epoch FROM now()) / p_window_seconds) * p_window_seconds);

  INSERT INTO public.rate_limit_counters AS c (key, window_start, hits)
  VALUES (p_key, v_window, 1)
  ON CONFLICT (key, window_start) DO UPDATE SET hits = c.hits + 1
  RETURNING c.hits INTO v_hits;

  -- Opportunistic cleanup keeps the table bounded.
  IF random() < 0.02 THEN
    DELETE FROM public.rate_limit_counters WHERE window_start < now() - interval '2 days';
  END IF;

  allowed     := v_hits <= p_limit;
  remaining   := GREATEST(p_limit - v_hits, 0);
  retry_after := CASE
    WHEN v_hits <= p_limit THEN 0
    ELSE GREATEST(CEIL(EXTRACT(EPOCH FROM (v_window + make_interval(secs => p_window_seconds) - now())))::INTEGER, 1)
  END;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION public.rate_limit_hit(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rate_limit_hit(TEXT, INTEGER, INTEGER) TO service_role;

-- ------------------------------------------------------------
-- 4. Neutralise the unsafe increment_credit() RPC
--    (SECURITY DEFINER, arbitrary customer + amount, no auth check)
--    Replaced by the ledger-backed functions in 005_financial_core.sql.
--    The function is kept (not dropped) so existing deploys fail loudly
--    instead of silently; drop it in a later cleanup migration.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.increment_credit(customer_id UUID, amount NUMERIC)
RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'increment_credit() is disabled. Credits are issued through the credit ledger only.';
END;
$$;
REVOKE ALL ON FUNCTION public.increment_credit(UUID, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------
-- 5. Schema integrity: contradictory NOT NULL + ON DELETE SET NULL
--    Financial history must survive account / menu-item removal.
-- ------------------------------------------------------------
ALTER TABLE public.orders      ALTER COLUMN customer_id  DROP NOT NULL;
ALTER TABLE public.order_items ALTER COLUMN food_item_id DROP NOT NULL;

-- ------------------------------------------------------------
-- 6. Weekly subscriptions: private + owned by a verified customer
-- ------------------------------------------------------------
ALTER TABLE public.weekly_subscriptions
  ADD COLUMN IF NOT EXISTS customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS order_id    UUID REFERENCES public.orders(id)    ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS plan_slug   TEXT,
  ADD COLUMN IF NOT EXISTS source      TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS end_date    DATE;

ALTER TABLE public.weekly_subscriptions DROP CONSTRAINT IF EXISTS weekly_subscriptions_status_check;
ALTER TABLE public.weekly_subscriptions
  ADD CONSTRAINT weekly_subscriptions_status_check
  CHECK (status IN ('pending_payment', 'pending_verification', 'active', 'paused', 'expired', 'cancelled'));

CREATE INDEX IF NOT EXISTS idx_weekly_subscriptions_customer ON public.weekly_subscriptions (customer_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_weekly_subscriptions_order_plan
  ON public.weekly_subscriptions (order_id, plan_slug) WHERE order_id IS NOT NULL;

-- Conservative backfill: only an exact, unique e-mail match is attached.
-- Everything else stays NULL and is listed by the review view below.
UPDATE public.weekly_subscriptions ws
SET customer_id = c.id
FROM public.customers c
WHERE ws.customer_id IS NULL
  AND ws.email IS NOT NULL
  AND lower(ws.email) = lower(c.email)
  -- Ambiguity guard: attach only when exactly ONE customer owns that address.
  AND (SELECT count(*) FROM public.customers c2 WHERE lower(c2.email) = lower(ws.email)) = 1;

CREATE OR REPLACE VIEW public.weekly_subscriptions_needing_review AS
  SELECT id, user_name, email, package_plan, status, created_at
  FROM public.weekly_subscriptions
  WHERE customer_id IS NULL;
REVOKE ALL ON public.weekly_subscriptions_needing_review FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 7. Row Level Security + privileges (least privilege)
--    Supabase grants broad default privileges to anon/authenticated,
--    so privileges are revoked explicitly instead of relying on RLS alone.
-- ------------------------------------------------------------

-- 7.1 customers --------------------------------------------------
DROP POLICY IF EXISTS "customers_own" ON public.customers;
DROP POLICY IF EXISTS customers_select_own ON public.customers;
DROP POLICY IF EXISTS customers_update_own ON public.customers;
CREATE POLICY customers_select_own ON public.customers
  FOR SELECT TO authenticated USING (auth.uid() = id);
CREATE POLICY customers_update_own ON public.customers
  FOR UPDATE TO authenticated USING (auth.uid() = id) WITH CHECK (auth.uid() = id);

REVOKE ALL ON public.customers FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.customers TO authenticated;
-- Customers may edit only these columns. account_credit, email, id, etc. are NOT editable.
GRANT UPDATE (name, phone, address, avatar_url) ON public.customers TO authenticated;

-- 7.2 orders / order_items ---------------------------------------
DROP POLICY IF EXISTS "orders_own" ON public.orders;
DROP POLICY IF EXISTS orders_select_own ON public.orders;
CREATE POLICY orders_select_own ON public.orders
  FOR SELECT TO authenticated USING (auth.uid() = customer_id);
REVOKE ALL ON public.orders FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.orders TO authenticated;

DROP POLICY IF EXISTS "order_items_own" ON public.order_items;
DROP POLICY IF EXISTS order_items_select_own ON public.order_items;
CREATE POLICY order_items_select_own ON public.order_items
  FOR SELECT TO authenticated USING (
    EXISTS (SELECT 1 FROM public.orders o WHERE o.id = order_items.order_id AND o.customer_id = auth.uid())
  );
REVOKE ALL ON public.order_items FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.order_items TO authenticated;

-- 7.3 coupons ----------------------------------------------------
DROP POLICY IF EXISTS "coupons_own" ON public.coupons;
DROP POLICY IF EXISTS "coupons_insert_own" ON public.coupons;
DROP POLICY IF EXISTS coupons_select_own ON public.coupons;
CREATE POLICY coupons_select_own ON public.coupons
  FOR SELECT TO authenticated USING (auth.uid() = owner_id);
REVOKE ALL ON public.coupons FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.coupons TO authenticated;

-- 7.4 weekly_subscriptions --------------------------------------
DROP POLICY IF EXISTS "weekly_subscriptions_all" ON public.weekly_subscriptions;
DROP POLICY IF EXISTS weekly_subscriptions_select_own ON public.weekly_subscriptions;
CREATE POLICY weekly_subscriptions_select_own ON public.weekly_subscriptions
  FOR SELECT TO authenticated USING (customer_id IS NOT NULL AND customer_id = auth.uid());
REVOKE ALL ON public.weekly_subscriptions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.weekly_subscriptions TO authenticated;

-- 7.5 food_items -------------------------------------------------
DROP POLICY IF EXISTS "food_items_read_active" ON public.food_items;
DROP POLICY IF EXISTS "food_items_customer_suggest" ON public.food_items;
DROP POLICY IF EXISTS food_items_public_read ON public.food_items;
DROP POLICY IF EXISTS food_items_suggest_own ON public.food_items;
CREATE POLICY food_items_public_read ON public.food_items
  FOR SELECT TO anon, authenticated USING (status = 'active' OR submitted_by = auth.uid());
CREATE POLICY food_items_suggest_own ON public.food_items
  FOR INSERT TO authenticated WITH CHECK (
    status = 'pending' AND submitted_by = auth.uid() AND COALESCE(is_featured, FALSE) = FALSE
  );
REVOKE ALL ON public.food_items FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.food_items TO anon, authenticated;
GRANT INSERT (name, description, price, calories, protein_g, carbs_g, fat_g, tags, image_url, category, status, submitted_by)
  ON public.food_items TO authenticated;

-- 7.6 deals (public read of active deals only) -------------------
REVOKE ALL ON public.deals FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.deals TO anon, authenticated;

-- 7.7 diet profiles + meal logs: own rows, ownership cannot be re-pointed
DROP POLICY IF EXISTS "diet_profiles_own" ON public.diet_profiles;
DROP POLICY IF EXISTS diet_profiles_select_own ON public.diet_profiles;
DROP POLICY IF EXISTS diet_profiles_write_own ON public.diet_profiles;
CREATE POLICY diet_profiles_select_own ON public.diet_profiles
  FOR SELECT TO authenticated USING (auth.uid() = customer_id);
CREATE POLICY diet_profiles_write_own ON public.diet_profiles
  FOR ALL TO authenticated USING (auth.uid() = customer_id) WITH CHECK (auth.uid() = customer_id);
REVOKE ALL ON public.diet_profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.diet_profiles TO authenticated;

DROP POLICY IF EXISTS "meal_logs_own" ON public.daily_meal_logs;
DROP POLICY IF EXISTS meal_logs_own ON public.daily_meal_logs;
CREATE POLICY meal_logs_own ON public.daily_meal_logs
  FOR ALL TO authenticated USING (auth.uid() = customer_id) WITH CHECK (auth.uid() = customer_id);
REVOKE ALL ON public.daily_meal_logs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.daily_meal_logs TO authenticated;

-- ------------------------------------------------------------
-- 8. Integrity constraints (NOT VALID: new writes are checked, existing
--    rows are reported rather than rejected / rewritten)
-- ------------------------------------------------------------
SELECT public._add_constraint_if_missing('public.food_items',  'food_items_price_nonneg',     'CHECK (price >= 0)');
SELECT public._add_constraint_if_missing('public.orders',      'orders_subtotal_nonneg',      'CHECK (subtotal >= 0)');
SELECT public._add_constraint_if_missing('public.orders',      'orders_discount_nonneg',      'CHECK (discount_amount >= 0)');
SELECT public._add_constraint_if_missing('public.orders',      'orders_total_nonneg',         'CHECK (total >= 0)');
SELECT public._add_constraint_if_missing('public.order_items', 'order_items_qty_positive',    'CHECK (quantity > 0)');
SELECT public._add_constraint_if_missing('public.order_items', 'order_items_price_nonneg',    'CHECK (price_at_order >= 0)');
SELECT public._add_constraint_if_missing('public.customers',   'customers_credit_nonneg',     'CHECK (account_credit >= 0)');
SELECT public._add_constraint_if_missing('public.coupons',     'coupons_percent_range',       'CHECK (friend_discount_percent >= 0 AND friend_discount_percent <= 100)');
SELECT public._add_constraint_if_missing('public.coupons',     'coupons_times_used_valid',    'CHECK (times_used >= 0 AND times_used <= max_uses)');
SELECT public._add_constraint_if_missing('public.deals',       'deals_value_positive',        'CHECK (discount_value > 0)');
SELECT public._add_constraint_if_missing('public.deals',       'deals_percent_range',         'CHECK (discount_type <> ''percentage'' OR discount_value <= 100)');
SELECT public._add_constraint_if_missing('public.diet_profiles','diet_age_range',             'CHECK (age IS NULL OR (age BETWEEN 10 AND 100))');
SELECT public._add_constraint_if_missing('public.diet_profiles','diet_weight_range',          'CHECK (weight_kg IS NULL OR (weight_kg BETWEEN 20 AND 400))');
SELECT public._add_constraint_if_missing('public.diet_profiles','diet_height_range',          'CHECK (height_cm IS NULL OR (height_cm BETWEEN 80 AND 260))');

NOTIFY pgrst, 'reload schema';

