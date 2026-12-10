-- ============================================================
-- 005_financial_core.sql
-- Ledger-backed credits, atomic coupons, structured payment state,
-- idempotent atomic order creation, settlement / cancellation / refund.
--
-- Requires 004_security_foundation.sql.
-- All write functions are SECURITY DEFINER with a fixed search_path and are
-- executable ONLY by service_role (the Next.js server after it has
-- authenticated + authorised the caller). They are never callable by
-- anon / authenticated database roles.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Catalog identity: stable slug so legacy ids ('camos-chicken-karahi',
--    'plan-winter_7') map EXACTLY to a database product (no fuzzy matching).
-- ------------------------------------------------------------
ALTER TABLE public.food_items ADD COLUMN IF NOT EXISTS legacy_slug TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_food_items_legacy_slug ON public.food_items (legacy_slug) WHERE legacy_slug IS NOT NULL;

-- ------------------------------------------------------------
-- 2. orders: structured payment + fulfilment state (separate from each other)
-- ------------------------------------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS payment_method          TEXT,
  ADD COLUMN IF NOT EXISTS payment_status          TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS fulfilment_status       TEXT NOT NULL DEFAULT 'placed',
  ADD COLUMN IF NOT EXISTS coupon_discount         NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS deal_discount           NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS credit_applied          NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS idempotency_key         TEXT,
  ADD COLUMN IF NOT EXISTS request_hash            TEXT,
  ADD COLUMN IF NOT EXISTS payment_reference       TEXT,
  ADD COLUMN IF NOT EXISTS payment_verified_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS payment_verified_by     UUID,
  ADD COLUMN IF NOT EXISTS payment_rejection_reason TEXT,
  ADD COLUMN IF NOT EXISTS payment_needs_review    BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS archived_at             TIMESTAMPTZ;

DO $$
BEGIN
  -- Legacy rows: never assume a historic 'paid' was a genuine external payment.
  UPDATE public.orders
  SET fulfilment_status = CASE status
        WHEN 'confirmed' THEN 'confirmed'
        WHEN 'preparing' THEN 'preparing'
        WHEN 'delivered' THEN 'delivered'
        WHEN 'cancelled' THEN 'cancelled'
        ELSE 'placed' END,
      payment_status = CASE status WHEN 'cancelled' THEN 'cancelled' ELSE 'pending' END,
      payment_needs_review = (status IN ('paid', 'confirmed', 'preparing', 'delivered'))
  WHERE idempotency_key IS NULL AND payment_method IS NULL;
END $$;

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_payment_method_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_payment_method_check
  CHECK (payment_method IS NULL OR payment_method IN ('cod', 'jazzcash', 'stripe', 'credit'));
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_payment_status_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_payment_status_check
  CHECK (payment_status IN ('pending','proof_submitted','under_review','verified','failed','rejected','cancelled','refunded','partially_refunded'));
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_fulfilment_status_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_fulfilment_status_check
  CHECK (fulfilment_status IN ('placed','confirmed','preparing','ready','out_for_delivery','delivered','cancelled'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_idempotency ON public.orders (customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_payment_status ON public.orders (payment_status);
CREATE INDEX IF NOT EXISTS idx_orders_created ON public.orders (created_at DESC);

-- Keep the legacy `status` column in sync with fulfilment_status so existing
-- UI keeps working. New code never writes 'paid' into it.
CREATE OR REPLACE FUNCTION public.sync_legacy_order_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.status := CASE NEW.fulfilment_status
    WHEN 'placed' THEN 'pending'
    WHEN 'confirmed' THEN 'confirmed'
    WHEN 'preparing' THEN 'preparing'
    WHEN 'ready' THEN 'preparing'
    WHEN 'out_for_delivery' THEN 'preparing'
    WHEN 'delivered' THEN 'delivered'
    WHEN 'cancelled' THEN 'cancelled'
    ELSE NEW.status END;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS orders_sync_legacy_status ON public.orders;
CREATE TRIGGER orders_sync_legacy_status
  BEFORE INSERT OR UPDATE OF fulfilment_status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.sync_legacy_order_status();

-- ------------------------------------------------------------
-- 3. credit_ledger : every credit movement, append-only
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.credit_ledger (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  customer_id     UUID NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  type            TEXT NOT NULL CHECK (type IN (
                    'opening_balance','referral_reward','signup_reward','credit_spent',
                    'credit_released','credit_refund','reward_reversal','admin_adjustment','expiration')),
  amount          NUMERIC(12,2) NOT NULL CHECK (amount <> 0),   -- signed: + credit, - debit
  order_id        UUID REFERENCES public.orders(id) ON DELETE RESTRICT,
  coupon_id       UUID REFERENCES public.coupons(id) ON DELETE RESTRICT,
  redemption_id   UUID,
  reason          TEXT NOT NULL CHECK (length(reason) > 0),
  idempotency_key TEXT UNIQUE,
  actor_id        UUID,
  reverses_id     UUID REFERENCES public.credit_ledger(id) ON DELETE RESTRICT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_credit_ledger_customer ON public.credit_ledger (customer_id, created_at DESC);
-- A referral redemption can pay out its reward at most once.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_reward_once ON public.credit_ledger (redemption_id) WHERE type = 'referral_reward';
-- An order's reservation can be released at most once.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_release_once ON public.credit_ledger (reverses_id) WHERE type IN ('credit_released','reward_reversal');

ALTER TABLE public.credit_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.credit_ledger FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.credit_ledger TO authenticated;
DROP POLICY IF EXISTS credit_ledger_select_own ON public.credit_ledger;
CREATE POLICY credit_ledger_select_own ON public.credit_ledger FOR SELECT TO authenticated USING (auth.uid() = customer_id);

DROP TRIGGER IF EXISTS credit_ledger_immutable ON public.credit_ledger;
CREATE TRIGGER credit_ledger_immutable
  BEFORE UPDATE OR DELETE ON public.credit_ledger
  FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_mutation();

-- Opening balances for existing customers: preserves every current balance,
-- creates no invented history.
INSERT INTO public.credit_ledger (customer_id, type, amount, reason, idempotency_key)
SELECT c.id, 'opening_balance', c.account_credit, 'Opening balance at ledger introduction', 'opening:' || c.id::text
FROM public.customers c
WHERE c.account_credit <> 0
ON CONFLICT (idempotency_key) DO NOTHING;

-- ------------------------------------------------------------
-- 4. coupon_redemptions
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.coupon_redemptions (
  id               UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  coupon_id        UUID NOT NULL REFERENCES public.coupons(id) ON DELETE RESTRICT,
  redeemer_id      UUID NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  owner_id         UUID NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  order_id         UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  discount_percent NUMERIC(5,2) NOT NULL CHECK (discount_percent BETWEEN 0 AND 100),
  discount_amount  NUMERIC(12,2) NOT NULL CHECK (discount_amount >= 0),
  is_self          BOOLEAN NOT NULL DEFAULT FALSE,
  reward_percent   NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (reward_percent BETWEEN 0 AND 100),
  reward_amount    NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (reward_amount >= 0),
  reward_reversal_status TEXT,
  status           TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','redeemed','released')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at     TIMESTAMPTZ,
  UNIQUE (order_id)
);
CREATE INDEX IF NOT EXISTS idx_redemptions_coupon ON public.coupon_redemptions (coupon_id, status);

ALTER TABLE public.coupon_redemptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.coupon_redemptions FROM PUBLIC, anon, authenticated;

ALTER TABLE public.coupons ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

-- ------------------------------------------------------------
-- 5. Payments, proofs, webhooks, history
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payment_transactions (
  id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  order_id      UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  provider      TEXT NOT NULL CHECK (provider IN ('stripe','jazzcash','cod')),
  provider_ref  TEXT,
  amount_expected NUMERIC(12,2) NOT NULL CHECK (amount_expected >= 0),
  amount_received NUMERIC(12,2),
  currency      TEXT NOT NULL DEFAULT 'PKR',
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','submitted','verified','rejected','failed','expired','refunded')),
  verified_by   UUID,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- One live use per provider reference (duplicate JazzCash TID / Stripe session detection).
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_ref_live
  ON public.payment_transactions (provider, provider_ref)
  WHERE provider_ref IS NOT NULL AND status NOT IN ('rejected','failed','expired');
CREATE INDEX IF NOT EXISTS idx_payment_tx_order ON public.payment_transactions (order_id);
ALTER TABLE public.payment_transactions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_transactions FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.payment_proofs (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  order_id     UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  customer_id  UUID NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  storage_path TEXT NOT NULL UNIQUE,
  mime_type    TEXT NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/webp')),
  size_bytes   INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  sha256       TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_payment_proofs_order ON public.payment_proofs (order_id);
ALTER TABLE public.payment_proofs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_proofs FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.webhook_events (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  provider     TEXT NOT NULL,
  event_id     TEXT NOT NULL,
  event_type   TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','processed','ignored','failed')),
  order_id     UUID,
  safe_error   TEXT,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  UNIQUE (provider, event_id)
);
ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.webhook_events FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.order_status_history (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  kind        TEXT NOT NULL CHECK (kind IN ('payment','fulfilment','created')),
  from_status TEXT,
  to_status   TEXT NOT NULL,
  actor_id    UUID,
  reason      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_order_history_order ON public.order_status_history (order_id, created_at);
ALTER TABLE public.order_status_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.order_status_history FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 6. Internal: apply a credit movement atomically + ledger row
--    UPDATE takes a row lock => concurrent spends are serialised and the
--    balance can never go negative.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._credit_apply(
  p_customer UUID, p_amount NUMERIC, p_type TEXT, p_reason TEXT,
  p_order UUID, p_coupon UUID, p_redemption UUID, p_key TEXT, p_actor UUID, p_reverses UUID
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id UUID;
BEGIN
  IF p_amount IS NULL OR p_amount = 0 THEN
    RAISE EXCEPTION 'ERR:invalid_amount';
  END IF;

  IF p_key IS NOT NULL THEN
    SELECT id INTO v_id FROM public.credit_ledger WHERE idempotency_key = p_key;
    IF FOUND THEN RETURN v_id; END IF;
  END IF;

  UPDATE public.customers
  SET account_credit = account_credit + p_amount
  WHERE id = p_customer AND account_credit + p_amount >= 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ERR:insufficient_credit';
  END IF;

  INSERT INTO public.credit_ledger (customer_id, type, amount, order_id, coupon_id, redemption_id, reason, idempotency_key, actor_id, reverses_id)
  VALUES (p_customer, p_type, p_amount, p_order, p_coupon, p_redemption, p_reason, p_key, p_actor, p_reverses)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public._credit_apply(UUID, NUMERIC, TEXT, TEXT, UUID, UUID, UUID, TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated;

-- Authorised administrative adjustment (positive or negative), always ledgered.
CREATE OR REPLACE FUNCTION public.admin_adjust_credit(p_customer UUID, p_amount NUMERIC, p_reason TEXT, p_actor UUID, p_key TEXT)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM public.admin_users WHERE user_id = p_actor AND is_active) THEN
    RAISE EXCEPTION 'ERR:not_admin';
  END IF;
  IF p_reason IS NULL OR length(trim(p_reason)) < 5 THEN
    RAISE EXCEPTION 'ERR:reason_required';
  END IF;
  IF p_key IS NULL OR length(p_key) < 8 THEN
    RAISE EXCEPTION 'ERR:idempotency_key_required';
  END IF;
  RETURN public._credit_apply(p_customer, p_amount, 'admin_adjustment', p_reason, NULL, NULL, NULL, 'adj:' || p_key, p_actor, NULL);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_adjust_credit(UUID, NUMERIC, TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_adjust_credit(UUID, NUMERIC, TEXT, UUID, TEXT) TO service_role;

-- ------------------------------------------------------------
-- 7. create_order_secure : idempotent, atomic, server-priced order creation
--    p_items : [{"key": "<uuid | legacy_slug>", "qty": 2}, ...]
--    p_config: {"friend_percent":10,"owner_self_percent":20,"owner_reward_percent":20}
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_order_secure(
  p_customer UUID,
  p_items JSONB,
  p_payment_method TEXT,
  p_coupon_code TEXT,
  p_deal_id UUID,
  p_credit_requested NUMERIC,
  p_idempotency_key TEXT,
  p_address TEXT,
  p_notes TEXT,
  p_payment_reference TEXT,
  p_config JSONB
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_existing        public.orders%ROWTYPE;
  v_item            JSONB;
  v_key             TEXT;
  v_qty             INTEGER;
  v_food            public.food_items%ROWTYPE;
  v_lines           JSONB := '[]'::jsonb;
  v_line            JSONB;
  v_subtotal        NUMERIC(12,2) := 0;
  v_seen            TEXT[] := ARRAY[]::TEXT[];
  v_deal            public.deals%ROWTYPE;
  v_deal_discount   NUMERIC(12,2) := 0;
  v_eligible        NUMERIC(12,2) := 0;
  v_coupon          public.coupons%ROWTYPE;
  v_coupon_discount NUMERIC(12,2) := 0;
  v_coupon_pct      NUMERIC(5,2) := 0;
  v_reward_pct      NUMERIC(5,2) := 0;
  v_is_self         BOOLEAN := FALSE;
  v_reserved        INTEGER;
  v_balance         NUMERIC(12,2);
  v_credit          NUMERIC(12,2) := 0;
  v_remaining       NUMERIC(12,2);
  v_total           NUMERIC(12,2);
  v_order_id        UUID;
  v_redemption_id   UUID;
  v_customer        public.customers%ROWTYPE;
  v_method          TEXT := lower(coalesce(p_payment_method, ''));
  v_hash            TEXT;
  v_max_lines CONSTANT INTEGER := 30;
  v_max_qty   CONSTANT INTEGER := 20;
BEGIN
  IF p_customer IS NULL THEN RAISE EXCEPTION 'ERR:unauthenticated'; END IF;
  IF p_idempotency_key IS NULL OR length(p_idempotency_key) < 16 OR length(p_idempotency_key) > 100 THEN
    RAISE EXCEPTION 'ERR:invalid_idempotency_key';
  END IF;
  IF v_method NOT IN ('cod','jazzcash','stripe') THEN RAISE EXCEPTION 'ERR:invalid_payment_method'; END IF;

  -- Serialise every attempt that shares (customer, idempotency key) so a concurrent
  -- duplicate waits for the first to commit and then REPLAYS instead of failing on
  -- coupon/credit locks it would otherwise find already taken.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_customer::text || ':' || p_idempotency_key, 0));


  -- Fingerprint of the material request contents (order-insensitive for items).
  v_hash := md5(concat_ws('|',
    COALESCE((SELECT jsonb_agg(x ORDER BY x->>'key')::text FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(p_items) = 'array' THEN p_items ELSE '[]'::jsonb END) x), ''),
    v_method, COALESCE(upper(trim(p_coupon_code)), ''), COALESCE(p_deal_id::text, ''),
    COALESCE(round(p_credit_requested, 2)::text, '0'), COALESCE(p_address, ''), COALESCE(p_notes, ''),
    COALESCE(upper(trim(p_payment_reference)), '')));

  -- Idempotent replay: same customer + same key => original result.
  SELECT * INTO v_existing FROM public.orders WHERE customer_id = p_customer AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.request_hash IS NOT NULL AND v_existing.request_hash <> v_hash THEN
      RAISE EXCEPTION 'ERR:idempotency_conflict';
    END IF;
    RETURN jsonb_build_object('order_id', v_existing.id, 'subtotal', v_existing.subtotal, 'discount', v_existing.discount_amount,
      'credit_applied', v_existing.credit_applied, 'total', v_existing.total, 'payment_method', v_existing.payment_method,
      'payment_status', v_existing.payment_status, 'replayed', TRUE);
  END IF;

  SELECT * INTO v_customer FROM public.customers WHERE id = p_customer;
  IF NOT FOUND THEN RAISE EXCEPTION 'ERR:no_profile'; END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'ERR:empty_cart';
  END IF;
  IF jsonb_array_length(p_items) > v_max_lines THEN RAISE EXCEPTION 'ERR:too_many_items'; END IF;

  -- Resolve every line to an authoritative product. EXACT id or EXACT slug only.
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_key := v_item->>'key';
    BEGIN
      v_qty := (v_item->>'qty')::INTEGER;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'ERR:invalid_quantity';
    END;
    IF v_key IS NULL OR length(v_key) = 0 OR length(v_key) > 100 THEN RAISE EXCEPTION 'ERR:unknown_product'; END IF;
    IF v_qty IS NULL OR v_qty < 1 OR v_qty > v_max_qty THEN RAISE EXCEPTION 'ERR:invalid_quantity'; END IF;

    IF v_key ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      SELECT * INTO v_food FROM public.food_items WHERE id = v_key::uuid;
    ELSE
      SELECT * INTO v_food FROM public.food_items WHERE legacy_slug = v_key;
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'ERR:unknown_product:%', v_key; END IF;
    IF v_food.status <> 'active' THEN RAISE EXCEPTION 'ERR:product_unavailable:%', v_food.name; END IF;
    IF v_food.id::text = ANY (v_seen) THEN RAISE EXCEPTION 'ERR:duplicate_line'; END IF;
    v_seen := v_seen || v_food.id::text;

    v_subtotal := v_subtotal + (v_food.price * v_qty);
    v_lines := v_lines || jsonb_build_object(
      'id', v_food.id, 'name', v_food.name, 'price', v_food.price, 'qty', v_qty,
      'calories', v_food.calories, 'category', v_food.category, 'slug', v_food.legacy_slug);
  END LOOP;

  -- Deal (server-side restriction checks).
  IF p_deal_id IS NOT NULL THEN
    SELECT * INTO v_deal FROM public.deals
    WHERE id = p_deal_id AND is_active AND starts_at <= now() AND (ends_at IS NULL OR ends_at > now());
    IF NOT FOUND THEN RAISE EXCEPTION 'ERR:invalid_deal'; END IF;
    IF v_subtotal < COALESCE(v_deal.min_order_amount, 0) THEN RAISE EXCEPTION 'ERR:deal_minimum_not_met'; END IF;

    IF v_deal.applies_to = 'storewide' THEN
      v_eligible := v_subtotal;
    ELSIF v_deal.applies_to = 'item' THEN
      SELECT COALESCE(SUM((l->>'price')::numeric * (l->>'qty')::int), 0) INTO v_eligible
      FROM jsonb_array_elements(v_lines) l WHERE (l->>'id')::uuid = v_deal.item_id;
    ELSE
      SELECT COALESCE(SUM((l->>'price')::numeric * (l->>'qty')::int), 0) INTO v_eligible
      FROM jsonb_array_elements(v_lines) l WHERE v_deal.category IS NOT NULL AND l->>'category' = v_deal.category;
    END IF;

    IF v_deal.discount_type = 'percentage' THEN
      v_deal_discount := round(v_eligible * LEAST(v_deal.discount_value, 100) / 100, 2);
    ELSE
      v_deal_discount := LEAST(v_deal.discount_value, v_eligible);
    END IF;
    IF v_deal.max_discount_amount IS NOT NULL THEN v_deal_discount := LEAST(v_deal_discount, v_deal.max_discount_amount); END IF;
    v_deal_discount := GREATEST(LEAST(v_deal_discount, v_eligible), 0);
  END IF;

  -- Coupon: row lock => two concurrent orders can never both take the last use.
  IF p_coupon_code IS NOT NULL AND length(trim(p_coupon_code)) > 0 THEN
    SELECT * INTO v_coupon FROM public.coupons
    WHERE code = upper(trim(p_coupon_code)) AND archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'ERR:invalid_coupon'; END IF;
    IF NOT v_coupon.is_active THEN RAISE EXCEPTION 'ERR:coupon_inactive'; END IF;

    SELECT count(*) INTO v_reserved FROM public.coupon_redemptions WHERE coupon_id = v_coupon.id AND status = 'reserved';
    IF v_coupon.times_used + v_reserved >= v_coupon.max_uses THEN RAISE EXCEPTION 'ERR:coupon_used'; END IF;

    v_is_self := (v_coupon.owner_id = p_customer);
    v_coupon_pct := CASE WHEN v_is_self THEN (p_config->>'owner_self_percent')::numeric ELSE (p_config->>'friend_percent')::numeric END;
    v_reward_pct := CASE WHEN v_is_self THEN 0 ELSE (p_config->>'owner_reward_percent')::numeric END;
    IF v_coupon_pct IS NULL OR v_coupon_pct < 0 OR v_coupon_pct > 100 OR v_reward_pct < 0 OR v_reward_pct > 100 THEN
      RAISE EXCEPTION 'ERR:invalid_reward_config';
    END IF;
    v_coupon_discount := round(v_subtotal * v_coupon_pct / 100, 2);
  END IF;

  -- Credit: lock the balance row; cap at what is available AND what is still owed.
  v_remaining := GREATEST(v_subtotal - v_deal_discount - v_coupon_discount, 0);
  IF COALESCE(p_credit_requested, 0) < 0 THEN RAISE EXCEPTION 'ERR:invalid_credit'; END IF;
  IF COALESCE(p_credit_requested, 0) > 0 THEN
    SELECT account_credit INTO v_balance FROM public.customers WHERE id = p_customer FOR UPDATE;
    v_credit := LEAST(round(p_credit_requested, 2), v_balance, v_remaining);
  END IF;

  v_total := v_remaining - v_credit;

  IF v_method = 'jazzcash' AND v_total > 0 AND (p_payment_reference IS NULL OR length(trim(p_payment_reference)) < 6) THEN
    RAISE EXCEPTION 'ERR:payment_reference_required';
  END IF;
  IF v_total = 0 THEN v_method := 'credit'; END IF;

  INSERT INTO public.orders (customer_id, coupon_id, deal_id, subtotal, discount_amount, total, delivery_address, notes,
    payment_method, payment_status, fulfilment_status, coupon_discount, deal_discount, credit_applied, idempotency_key, payment_reference, status, request_hash)
  VALUES (p_customer, CASE WHEN v_coupon.id IS NOT NULL THEN v_coupon.id END, p_deal_id, v_subtotal,
    v_deal_discount + v_coupon_discount + v_credit, v_total, left(p_address, 500), left(p_notes, 1000),
    v_method, 'pending', 'placed', v_coupon_discount, v_deal_discount, v_credit, p_idempotency_key,
    CASE WHEN v_method = 'jazzcash' THEN upper(trim(p_payment_reference)) END, 'pending', v_hash)
  ON CONFLICT (customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
  RETURNING id INTO v_order_id;

  IF v_order_id IS NULL THEN
    -- A concurrent identical request won the race: return its order.
    SELECT * INTO v_existing FROM public.orders WHERE customer_id = p_customer AND idempotency_key = p_idempotency_key;
    RETURN jsonb_build_object('order_id', v_existing.id, 'subtotal', v_existing.subtotal, 'discount', v_existing.discount_amount,
      'credit_applied', v_existing.credit_applied, 'total', v_existing.total, 'payment_method', v_existing.payment_method,
      'payment_status', v_existing.payment_status, 'replayed', TRUE);
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(v_lines) LOOP
    INSERT INTO public.order_items (order_id, food_item_id, quantity, price_at_order, name_at_order, calories_at_order)
    VALUES (v_order_id, (v_line->>'id')::uuid, (v_line->>'qty')::int, (v_line->>'price')::numeric, v_line->>'name', COALESCE((v_line->>'calories')::int, 0));
  END LOOP;

  IF v_coupon.id IS NOT NULL THEN
    INSERT INTO public.coupon_redemptions (coupon_id, redeemer_id, owner_id, order_id, discount_percent, discount_amount, is_self,
      reward_percent, reward_amount, status)
    VALUES (v_coupon.id, p_customer, v_coupon.owner_id, v_order_id, v_coupon_pct, v_coupon_discount, v_is_self,
      v_reward_pct, round(v_subtotal * v_reward_pct / 100, 2), 'reserved')
    RETURNING id INTO v_redemption_id;
  END IF;

  IF v_credit > 0 THEN
    PERFORM public._credit_apply(p_customer, -v_credit, 'credit_spent', 'Credit applied to order', v_order_id, NULL, NULL,
      'spend:' || v_order_id::text, p_customer, NULL);
  END IF;

  IF v_method = 'jazzcash' THEN
    INSERT INTO public.payment_transactions (order_id, provider, provider_ref, amount_expected, status)
    VALUES (v_order_id, 'jazzcash', upper(trim(p_payment_reference)), v_total, 'pending');
  END IF;

  -- Pending subscription records (never active before payment settles).
  INSERT INTO public.weekly_subscriptions (user_name, phone, email, package_plan, status, customer_id, order_id, plan_slug, source, notes)
  SELECT COALESCE(NULLIF(v_customer.name, ''), 'Customer'), COALESCE(NULLIF(v_customer.phone, ''), 'N/A'), v_customer.email,
         l->>'name', 'pending_payment', p_customer, v_order_id, COALESCE(l->>'slug', l->>'id'), 'order',
         'Created from order #' || left(v_order_id::text, 8)
  FROM jsonb_array_elements(v_lines) l WHERE l->>'category' = 'subscription';

  INSERT INTO public.order_status_history (order_id, kind, to_status, actor_id, reason)
  VALUES (v_order_id, 'created', 'placed', p_customer, 'Order created');

  IF v_total = 0 THEN
    PERFORM public.settle_order_payment(v_order_id, NULL, NULL, 0);
  END IF;

  RETURN jsonb_build_object('order_id', v_order_id, 'subtotal', v_subtotal, 'discount', v_deal_discount + v_coupon_discount + v_credit,
    'credit_applied', v_credit, 'total', v_total, 'payment_method', v_method,
    'payment_status', CASE WHEN v_total = 0 THEN 'verified' ELSE 'pending' END, 'replayed', FALSE);
END;
$$;

-- ------------------------------------------------------------
-- 8. settle_order_payment : the ONLY way an order becomes 'verified'
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.settle_order_payment(
  p_order UUID, p_actor UUID, p_provider_ref TEXT, p_received NUMERIC
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_red   public.coupon_redemptions%ROWTYPE;
  v_coupon public.coupons%ROWTYPE;
  v_reward NUMERIC(12,2) := 0;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ERR:order_not_found'; END IF;

  IF v_order.payment_status = 'verified' THEN
    RETURN jsonb_build_object('order_id', p_order, 'payment_status', 'verified', 'already_settled', TRUE);
  END IF;
  IF v_order.payment_status IN ('cancelled','refunded','partially_refunded','rejected','failed') OR v_order.fulfilment_status = 'cancelled' THEN
    RAISE EXCEPTION 'ERR:invalid_payment_transition';
  END IF;
  IF p_received IS NOT NULL AND p_received < v_order.total THEN
    RAISE EXCEPTION 'ERR:amount_mismatch';
  END IF;

  UPDATE public.orders
  SET payment_status = 'verified', payment_verified_at = now(), payment_verified_by = p_actor, payment_rejection_reason = NULL
  WHERE id = p_order;

  UPDATE public.payment_transactions
  SET status = 'verified', amount_received = COALESCE(p_received, amount_expected), verified_by = p_actor, updated_at = now()
  WHERE order_id = p_order AND status IN ('pending','submitted');

  INSERT INTO public.order_status_history (order_id, kind, from_status, to_status, actor_id, reason)
  VALUES (p_order, 'payment', v_order.payment_status, 'verified', p_actor, 'Payment verified');

  -- Subscriptions activate only now. Business dates use Asia/Karachi.
  UPDATE public.weekly_subscriptions
  SET status = 'active', start_date = (now() AT TIME ZONE 'Asia/Karachi')::date
  WHERE order_id = p_order AND status IN ('pending_payment','pending_verification');

  -- Coupon redemption completes; referral reward is issued exactly once.
  SELECT * INTO v_red FROM public.coupon_redemptions WHERE order_id = p_order AND status = 'reserved' FOR UPDATE;
  IF FOUND THEN
    UPDATE public.coupon_redemptions SET status = 'redeemed', completed_at = now() WHERE id = v_red.id;
    UPDATE public.coupons
    SET times_used = times_used + 1,
        is_active = (times_used + 1) < max_uses
    WHERE id = v_red.coupon_id;

    -- Reward only for real cash settlement (not for orders fully covered by credit),
    -- never for self-redemption. (Owner decision pending: see COUPON_AND_REWARD_RULES.md)
    IF NOT v_red.is_self AND v_red.reward_amount > 0 AND v_order.total > 0 THEN
      PERFORM public._credit_apply(v_red.owner_id, v_red.reward_amount, 'referral_reward',
        'Referral reward for order ' || left(p_order::text, 8), p_order, v_red.coupon_id, v_red.id,
        'reward:' || v_red.id::text, p_actor, NULL);
      v_reward := v_red.reward_amount;
    END IF;
  END IF;

  RETURN jsonb_build_object('order_id', p_order, 'payment_status', 'verified', 'reward_issued', v_reward, 'already_settled', FALSE);
END;
$$;

-- ------------------------------------------------------------
-- 9. release holds (cancel / reject / expire) and refund
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._release_order_holds(p_order UUID, p_actor UUID, p_reason TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_spend public.credit_ledger%ROWTYPE;
BEGIN
  UPDATE public.coupon_redemptions SET status = 'released', completed_at = now() WHERE order_id = p_order AND status = 'reserved';

  SELECT * INTO v_spend FROM public.credit_ledger WHERE order_id = p_order AND type = 'credit_spent';
  IF FOUND THEN
    PERFORM public._credit_apply(v_spend.customer_id, -v_spend.amount, 'credit_released', p_reason, p_order, NULL, NULL,
      'release:' || p_order::text, p_actor, v_spend.id);
  END IF;

  UPDATE public.weekly_subscriptions SET status = 'cancelled'
  WHERE order_id = p_order AND status IN ('pending_payment','pending_verification');

  UPDATE public.payment_transactions SET status = 'failed', updated_at = now() WHERE order_id = p_order AND status IN ('pending','submitted');
END;
$$;
REVOKE ALL ON FUNCTION public._release_order_holds(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.cancel_order_unpaid(p_order UUID, p_actor UUID, p_reason TEXT, p_payment_status TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
BEGIN
  IF p_payment_status NOT IN ('cancelled','rejected','failed') THEN RAISE EXCEPTION 'ERR:invalid_payment_status'; END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ERR:order_not_found'; END IF;

  IF v_order.fulfilment_status = 'cancelled' AND v_order.payment_status IN ('cancelled','rejected','failed') THEN
    RETURN jsonb_build_object('order_id', p_order, 'already_cancelled', TRUE);
  END IF;
  IF v_order.payment_status IN ('verified','refunded','partially_refunded') THEN
    RAISE EXCEPTION 'ERR:use_refund';
  END IF;
  IF v_order.fulfilment_status = 'delivered' THEN RAISE EXCEPTION 'ERR:invalid_fulfilment_transition'; END IF;

  UPDATE public.orders
  SET payment_status = p_payment_status, fulfilment_status = 'cancelled',
      payment_rejection_reason = CASE WHEN p_payment_status = 'rejected' THEN left(p_reason, 500) END
  WHERE id = p_order;

  PERFORM public._release_order_holds(p_order, p_actor, COALESCE(p_reason, 'Order cancelled'));

  INSERT INTO public.order_status_history (order_id, kind, from_status, to_status, actor_id, reason)
  VALUES (p_order, 'payment', v_order.payment_status, p_payment_status, p_actor, p_reason),
         (p_order, 'fulfilment', v_order.fulfilment_status, 'cancelled', p_actor, p_reason);

  RETURN jsonb_build_object('order_id', p_order, 'already_cancelled', FALSE);
END;
$$;

CREATE OR REPLACE FUNCTION public.refund_order(p_order UUID, p_actor UUID, p_reason TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order  public.orders%ROWTYPE;
  v_red    public.coupon_redemptions%ROWTYPE;
  v_reward public.credit_ledger%ROWTYPE;
  v_spend  public.credit_ledger%ROWTYPE;
  v_owner_bal NUMERIC(12,2);
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM public.admin_users WHERE user_id = p_actor AND is_active) THEN
    RAISE EXCEPTION 'ERR:not_admin';
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ERR:order_not_found'; END IF;
  IF v_order.payment_status = 'refunded' THEN
    RETURN jsonb_build_object('order_id', p_order, 'already_refunded', TRUE);
  END IF;
  IF v_order.payment_status <> 'verified' THEN RAISE EXCEPTION 'ERR:invalid_payment_transition'; END IF;

  UPDATE public.orders SET payment_status = 'refunded', fulfilment_status = 'cancelled' WHERE id = p_order;
  UPDATE public.payment_transactions SET status = 'refunded', updated_at = now() WHERE order_id = p_order AND status = 'verified';
  UPDATE public.weekly_subscriptions SET status = 'cancelled' WHERE order_id = p_order AND status IN ('active','paused');

  -- Credit the customer spent on this order goes back as credit.
  SELECT * INTO v_spend FROM public.credit_ledger WHERE order_id = p_order AND type = 'credit_spent';
  IF FOUND THEN
    PERFORM public._credit_apply(v_spend.customer_id, -v_spend.amount, 'credit_refund', 'Refund of credit used: ' || COALESCE(p_reason, ''),
      p_order, NULL, NULL, 'refund-credit:' || p_order::text, p_actor, v_spend.id);
  END IF;

  -- Referral reward reversal: only when the owner still has the credit. Otherwise flag for the owner (no negative balances).
  SELECT * INTO v_red FROM public.coupon_redemptions WHERE order_id = p_order AND status = 'redeemed';
  IF FOUND THEN
    SELECT * INTO v_reward FROM public.credit_ledger WHERE redemption_id = v_red.id AND type = 'referral_reward';
    IF FOUND THEN
      SELECT account_credit INTO v_owner_bal FROM public.customers WHERE id = v_red.owner_id FOR UPDATE;
      IF v_owner_bal >= v_reward.amount THEN
        PERFORM public._credit_apply(v_red.owner_id, -v_reward.amount, 'reward_reversal', 'Reward reversed: order refunded', p_order,
          v_red.coupon_id, v_red.id, 'reward-reversal:' || v_red.id::text, p_actor, v_reward.id);
        UPDATE public.coupon_redemptions SET reward_reversal_status = 'reversed' WHERE id = v_red.id;
      ELSE
        UPDATE public.coupon_redemptions SET reward_reversal_status = 'needs_owner_review' WHERE id = v_red.id;
      END IF;
    END IF;
  END IF;

  INSERT INTO public.order_status_history (order_id, kind, from_status, to_status, actor_id, reason)
  VALUES (p_order, 'payment', 'verified', 'refunded', p_actor, p_reason);

  RETURN jsonb_build_object('order_id', p_order, 'already_refunded', FALSE);
END;
$$;

-- ------------------------------------------------------------
-- 10. Payment proof / state helpers
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.mark_proof_submitted(p_order UUID, p_customer UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order AND customer_id = p_customer FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ERR:order_not_found'; END IF;
  IF v_order.payment_method <> 'jazzcash' THEN RAISE EXCEPTION 'ERR:invalid_payment_method'; END IF;
  IF v_order.payment_status NOT IN ('pending','proof_submitted') THEN RAISE EXCEPTION 'ERR:invalid_payment_transition'; END IF;
  UPDATE public.orders SET payment_status = 'proof_submitted' WHERE id = p_order;
  UPDATE public.payment_transactions SET status = 'submitted', updated_at = now() WHERE order_id = p_order AND status = 'pending';
  UPDATE public.weekly_subscriptions SET status = 'pending_verification' WHERE order_id = p_order AND status = 'pending_payment';
  INSERT INTO public.order_status_history (order_id, kind, from_status, to_status, actor_id, reason)
  VALUES (p_order, 'payment', v_order.payment_status, 'proof_submitted', p_customer, 'Payment proof stored');
END;
$$;

CREATE OR REPLACE FUNCTION public.set_fulfilment_status(p_order UUID, p_to TEXT, p_actor UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_ok BOOLEAN;
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM public.admin_users WHERE user_id = p_actor AND is_active) THEN
    RAISE EXCEPTION 'ERR:not_admin';
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ERR:order_not_found'; END IF;
  IF v_order.fulfilment_status = p_to THEN
    RETURN jsonb_build_object('order_id', p_order, 'fulfilment_status', p_to, 'unchanged', TRUE);
  END IF;
  IF p_to = 'cancelled' THEN
    RETURN public.cancel_order_unpaid(p_order, p_actor, 'Cancelled by administrator', 'cancelled');
  END IF;

  v_ok := CASE v_order.fulfilment_status
    WHEN 'placed'           THEN p_to IN ('confirmed')
    WHEN 'confirmed'        THEN p_to IN ('preparing')
    WHEN 'preparing'        THEN p_to IN ('ready','out_for_delivery','delivered')
    WHEN 'ready'            THEN p_to IN ('out_for_delivery','delivered')
    WHEN 'out_for_delivery' THEN p_to IN ('delivered')
    ELSE FALSE END;
  IF NOT v_ok THEN RAISE EXCEPTION 'ERR:invalid_fulfilment_transition'; END IF;

  UPDATE public.orders SET fulfilment_status = p_to WHERE id = p_order;
  INSERT INTO public.order_status_history (order_id, kind, from_status, to_status, actor_id, reason)
  VALUES (p_order, 'fulfilment', v_order.fulfilment_status, p_to, p_actor, NULL);
  RETURN jsonb_build_object('order_id', p_order, 'fulfilment_status', p_to, 'unchanged', FALSE);
END;
$$;

-- ------------------------------------------------------------
-- 11. Privileges: service_role ONLY
-- ------------------------------------------------------------
DO $$
DECLARE
  f TEXT;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.create_order_secure(uuid,jsonb,text,text,uuid,numeric,text,text,text,text,jsonb)',
    'public.settle_order_payment(uuid,uuid,text,numeric)',
    'public.cancel_order_unpaid(uuid,uuid,text,text)',
    'public.refund_order(uuid,uuid,text)',
    'public.mark_proof_submitted(uuid,uuid)',
    'public.set_fulfilment_status(uuid,text,uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

-- ------------------------------------------------------------
-- 12. Trigger functions are not part of the API surface. PostgreSQL only checks EXECUTE at
--     CREATE TRIGGER time, so revoking from API roles does not stop triggers firing, but it
--     removes them (incl. the SECURITY DEFINER audit trigger) from the callable RPC surface.
-- ------------------------------------------------------------
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prorettype = 'trigger'::regtype
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', r.sig);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';

