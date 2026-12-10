-- ============================================================
-- 009_approved_reward_rules.sql
-- Implements the owner-approved coupon & reward business rules:
--   1. Friend discount: 10% of original order subtotal
--   2. Owner referral reward: 20% of original order subtotal (after verified payment only)
--   3. Self-redemption: STRICTLY PROHIBITED (enforced in PostgreSQL)
--   4. Signup reward: DISABLED (0)
--   5. Deal + coupon + reward credit stacking: ALLOWED
--   6. Individual 90-day reward credit expiration (credit_lots + credit_allocations + FIFO)
--   7. Immediate expiry exclusion + idempotent reconciliation (reconcile_expired_credits)
--   8. Legacy balance preservation (proposed 90-day opening lot from migration timestamp)
--   9. Cancellation preserves original expiry; refund flags spent rewards for manual review
--      without deducting unrelated credits or double-deducting expired rewards.
--
-- Requires 004, 005 and 008. Additive and re-runnable. Never deletes customer data.
-- ============================================================

-- ------------------------------------------------------------
-- 1. credit_lots & credit_allocations
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.credit_lots (
  id               UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  customer_id      UUID NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  ledger_id        UUID NOT NULL UNIQUE REFERENCES public.credit_ledger(id) ON DELETE RESTRICT,
  original_amount  NUMERIC(12,2) NOT NULL CHECK (original_amount > 0),
  remaining_amount NUMERIC(12,2) NOT NULL CHECK (remaining_amount >= 0 AND remaining_amount <= original_amount),
  issued_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at       TIMESTAMPTZ NOT NULL,
  order_id         UUID REFERENCES public.orders(id) ON DELETE RESTRICT,
  redemption_id    UUID REFERENCES public.coupon_redemptions(id) ON DELETE RESTRICT,
  source           TEXT NOT NULL CHECK (source IN ('opening_balance','referral_reward','admin_adjustment')),
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','spent','expired','reversed')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_credit_lots_fifo
  ON public.credit_lots (customer_id, expires_at ASC, issued_at ASC, id ASC)
  WHERE status = 'active' AND remaining_amount > 0;
CREATE INDEX IF NOT EXISTS idx_credit_lots_expiry
  ON public.credit_lots (expires_at ASC)
  WHERE status = 'active' AND remaining_amount > 0;
CREATE UNIQUE INDEX IF NOT EXISTS uq_credit_lots_redemption
  ON public.credit_lots (redemption_id)
  WHERE redemption_id IS NOT NULL;

ALTER TABLE public.credit_lots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.credit_lots FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.credit_lots TO authenticated;
DROP POLICY IF EXISTS credit_lots_select_own ON public.credit_lots;
CREATE POLICY credit_lots_select_own ON public.credit_lots
  FOR SELECT TO authenticated USING (auth.uid() = customer_id);

CREATE TABLE IF NOT EXISTS public.credit_allocations (
  id                 UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  spending_ledger_id UUID NOT NULL REFERENCES public.credit_ledger(id) ON DELETE RESTRICT,
  lot_id             UUID NOT NULL REFERENCES public.credit_lots(id) ON DELETE RESTRICT,
  order_id           UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  amount             NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  restored_amount    NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (restored_amount >= 0 AND restored_amount <= amount),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_credit_allocations_order
  ON public.credit_allocations (order_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_credit_allocations_lot
  ON public.credit_allocations (lot_id);

ALTER TABLE public.credit_allocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.credit_allocations FROM PUBLIC, anon, authenticated;

ALTER TABLE public.coupon_redemptions
  ADD COLUMN IF NOT EXISTS unrecovered_reward_amount NUMERIC(12,2) NOT NULL DEFAULT 0;

-- ------------------------------------------------------------
-- 2. Legacy balance backfill (idempotent; proposed 90-day validity from migration time)
-- ------------------------------------------------------------
INSERT INTO public.credit_ledger (customer_id, type, amount, reason, idempotency_key)
SELECT c.id, 'opening_balance', c.account_credit, 'Opening balance at reward-lot introduction', 'opening:' || c.id::text
FROM public.customers c
WHERE c.account_credit > 0
  AND NOT EXISTS (SELECT 1 FROM public.credit_ledger l WHERE l.customer_id = c.id)
ON CONFLICT (idempotency_key) DO NOTHING;

INSERT INTO public.credit_lots (customer_id, ledger_id, original_amount, remaining_amount, issued_at, expires_at, source, status)
SELECT c.id,
       (SELECT l.id FROM public.credit_ledger l WHERE l.customer_id = c.id AND l.amount > 0 ORDER BY l.created_at ASC LIMIT 1),
       c.account_credit,
       c.account_credit,
       NOW(),
       NOW() + interval '90 days',
       'opening_balance',
       'active'
FROM public.customers c
WHERE c.account_credit > 0
  AND NOT EXISTS (SELECT 1 FROM public.credit_lots cl WHERE cl.customer_id = c.id)
  AND EXISTS (SELECT 1 FROM public.credit_ledger l WHERE l.customer_id = c.id AND l.amount > 0)
ON CONFLICT (ledger_id) DO NOTHING;

-- ------------------------------------------------------------
-- 3. Idempotent expiration reconciliation (single-customer or bounded batch)
--    Lock order: customers -> credit_lots (matches checkout & refund to prevent deadlocks).
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reconcile_expired_credits(
  p_customer UUID DEFAULT NULL,
  p_batch_limit INTEGER DEFAULT 500
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cust_id UUID;
  v_lot     public.credit_lots%ROWTYPE;
  v_lots    INTEGER := 0;
  v_total   NUMERIC(12,2) := 0;
  v_amt     NUMERIC(12,2);
  v_lim     INTEGER := LEAST(GREATEST(COALESCE(p_batch_limit, 500), 1), 5000);
BEGIN
  IF p_customer IS NOT NULL THEN
    PERFORM 1 FROM public.customers WHERE id = p_customer FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('expired_lots', 0, 'expired_amount', 0);
    END IF;

    FOR v_lot IN
      SELECT * FROM public.credit_lots
      WHERE customer_id = p_customer AND status = 'active' AND remaining_amount > 0 AND expires_at <= now()
      ORDER BY expires_at ASC, id ASC
      FOR UPDATE
    LOOP
      v_amt := v_lot.remaining_amount;
      UPDATE public.credit_lots SET remaining_amount = 0, status = 'expired' WHERE id = v_lot.id;
      PERFORM public._credit_apply(
        v_lot.customer_id, -v_amt, 'expiration',
        'Reward credit expired after 90 days',
        v_lot.order_id, NULL, v_lot.redemption_id,
        'expire:' || v_lot.id::text, NULL, v_lot.ledger_id
      );
      v_lots := v_lots + 1;
      v_total := v_total + v_amt;
    END LOOP;

    RETURN jsonb_build_object('expired_lots', v_lots, 'expired_amount', v_total);
  END IF;

  -- Bounded batch mode (for pg_cron or manual maintenance).
  FOR v_cust_id IN
    SELECT DISTINCT customer_id
    FROM public.credit_lots
    WHERE status = 'active' AND remaining_amount > 0 AND expires_at <= now()
    LIMIT v_lim
  LOOP
    PERFORM 1 FROM public.customers WHERE id = v_cust_id FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN CONTINUE; END IF;

    FOR v_lot IN
      SELECT * FROM public.credit_lots
      WHERE customer_id = v_cust_id AND status = 'active' AND remaining_amount > 0 AND expires_at <= now()
      ORDER BY expires_at ASC, id ASC
      FOR UPDATE
    LOOP
      v_amt := v_lot.remaining_amount;
      UPDATE public.credit_lots SET remaining_amount = 0, status = 'expired' WHERE id = v_lot.id;
      PERFORM public._credit_apply(
        v_lot.customer_id, -v_amt, 'expiration',
        'Reward credit expired after 90 days',
        v_lot.order_id, NULL, v_lot.redemption_id,
        'expire:' || v_lot.id::text, NULL, v_lot.ledger_id
      );
      v_lots := v_lots + 1;
      v_total := v_total + v_amt;
    END LOOP;
  END LOOP;

  RETURN jsonb_build_object('expired_lots', v_lots, 'expired_amount', v_total);
END;
$$;

-- ------------------------------------------------------------
-- 4. Internal helpers: issue a 90-day lot, spend FIFO, restore allocations
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._issue_credit_lot(
  p_customer UUID,
  p_amount NUMERIC,
  p_type TEXT,
  p_source TEXT,
  p_reason TEXT,
  p_order UUID,
  p_coupon UUID,
  p_redemption UUID,
  p_key TEXT,
  p_actor UUID,
  p_valid_days INTEGER DEFAULT 90
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ledger_id UUID;
BEGIN
  v_ledger_id := public._credit_apply(p_customer, p_amount, p_type, p_reason, p_order, p_coupon, p_redemption, p_key, p_actor, NULL);
  INSERT INTO public.credit_lots (customer_id, ledger_id, original_amount, remaining_amount, issued_at, expires_at, order_id, redemption_id, source, status)
  VALUES (p_customer, v_ledger_id, p_amount, p_amount, now(), now() + make_interval(days => p_valid_days), p_order, p_redemption, p_source, 'active')
  ON CONFLICT (ledger_id) DO NOTHING;
  RETURN v_ledger_id;
END;
$$;
REVOKE ALL ON FUNCTION public._issue_credit_lot(UUID, NUMERIC, TEXT, TEXT, TEXT, UUID, UUID, UUID, TEXT, UUID, INTEGER) FROM PUBLIC, anon, authenticated;

-- FIFO spending across active, non-expired lots (earliest expires_at first).
-- Caller MUST already hold FOR UPDATE on customers and have called reconcile_expired_credits(p_customer).
CREATE OR REPLACE FUNCTION public._spend_credit_fifo(
  p_customer UUID,
  p_amount NUMERIC,
  p_order UUID,
  p_actor UUID
) RETURNS NUMERIC
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_spend_ledger UUID;
  v_lot          public.credit_lots%ROWTYPE;
  v_left         NUMERIC(12,2) := round(COALESCE(p_amount, 0), 2);
  v_take         NUMERIC(12,2);
  v_spent        NUMERIC(12,2) := 0;
BEGIN
  IF v_left <= 0 THEN RETURN 0; END IF;

  v_spend_ledger := public._credit_apply(
    p_customer, -v_left, 'credit_spent', 'Credit applied to order',
    p_order, NULL, NULL, 'spend:' || p_order::text, p_actor, NULL
  );

  FOR v_lot IN
    SELECT * FROM public.credit_lots
    WHERE customer_id = p_customer AND status = 'active' AND remaining_amount > 0 AND expires_at > now()
    ORDER BY expires_at ASC, issued_at ASC, id ASC
    FOR UPDATE
  LOOP
    EXIT WHEN v_left <= 0;
    v_take := LEAST(v_lot.remaining_amount, v_left);
    UPDATE public.credit_lots
    SET remaining_amount = remaining_amount - v_take,
        status = CASE WHEN remaining_amount - v_take = 0 THEN 'spent' ELSE 'active' END
    WHERE id = v_lot.id;

    INSERT INTO public.credit_allocations (spending_ledger_id, lot_id, order_id, amount)
    VALUES (v_spend_ledger, v_lot.id, p_order, v_take);

    v_left := v_left - v_take;
    v_spent := v_spent + v_take;
  END LOOP;

  IF v_left <> 0 THEN
    RAISE EXCEPTION 'ERR:insufficient_credit';
  END IF;

  RETURN v_spent;
END;
$$;
REVOKE ALL ON FUNCTION public._spend_credit_fifo(UUID, NUMERIC, UUID, UUID) FROM PUBLIC, anon, authenticated;

-- Restores order credit allocations back to their ORIGINAL credit_lots (preserving original expires_at).
-- Slices whose original lot has already expired are NOT restored as spendable credit (an auditable
-- release + expiration pair keeps ledger = lots = account_credit).
CREATE OR REPLACE FUNCTION public._restore_order_credit_allocations(
  p_order UUID,
  p_ledger_type TEXT,
  p_key_prefix TEXT,
  p_reason TEXT,
  p_actor UUID
) RETURNS NUMERIC
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_spend       public.credit_ledger%ROWTYPE;
  v_rec         RECORD;
  v_restore     NUMERIC(12,2);
  v_valid_total NUMERIC(12,2) := 0;
  v_has_alloc   BOOLEAN := FALSE;
BEGIN
  SELECT * INTO v_spend FROM public.credit_ledger WHERE order_id = p_order AND type = 'credit_spent';
  IF NOT FOUND THEN RETURN 0; END IF;

  PERFORM 1 FROM public.customers WHERE id = v_spend.customer_id FOR UPDATE;
  PERFORM public.reconcile_expired_credits(v_spend.customer_id);

  FOR v_rec IN
    SELECT a.id AS alloc_id, a.lot_id, a.amount, a.restored_amount,
           l.expires_at, l.ledger_id AS lot_ledger_id, l.order_id AS lot_order_id, l.redemption_id AS lot_redemption_id
    FROM public.credit_allocations a
    JOIN public.credit_lots l ON l.id = a.lot_id
    WHERE a.order_id = p_order
    ORDER BY a.created_at ASC
    FOR UPDATE OF a, l
  LOOP
    v_has_alloc := TRUE;
    v_restore := v_rec.amount - v_rec.restored_amount;
    IF v_restore <= 0 THEN CONTINUE; END IF;

    UPDATE public.credit_allocations SET restored_amount = amount WHERE id = v_rec.alloc_id;

    IF v_rec.expires_at > now() THEN
      UPDATE public.credit_lots
      SET remaining_amount = remaining_amount + v_restore,
          status = 'active'
      WHERE id = v_rec.lot_id;
      v_valid_total := v_valid_total + v_restore;
    ELSE
      -- Original lot expired while the order was pending/paid: record auditable release + expiry
      -- without restarting the 90-day clock or restoring expired credit as spendable.
      PERFORM public._credit_apply(
        v_spend.customer_id, v_restore, p_ledger_type, p_reason || ' (original lot expired)',
        p_order, NULL, NULL, p_key_prefix || ':exp-rel:' || v_rec.alloc_id::text, p_actor, v_spend.id
      );
      PERFORM public._credit_apply(
        v_spend.customer_id, -v_restore, 'expiration', 'Restored credit expired (original 90-day window passed)',
        v_rec.lot_order_id, NULL, v_rec.lot_redemption_id, 'expire-restore:' || v_rec.alloc_id::text, p_actor, v_rec.lot_ledger_id
      );
      UPDATE public.credit_lots SET status = 'expired' WHERE id = v_rec.lot_id AND remaining_amount = 0;
    END IF;
  END LOOP;

  IF NOT v_has_alloc THEN
    -- Pre-009 legacy order with no credit_allocations rows: restore into a 90-day lot idempotently.
    PERFORM public._issue_credit_lot(
      v_spend.customer_id, -v_spend.amount, p_ledger_type, 'opening_balance', p_reason,
      p_order, NULL, NULL, p_key_prefix || ':' || p_order::text, p_actor, 90
    );
    RETURN -v_spend.amount;
  END IF;

  IF v_valid_total > 0 THEN
    PERFORM public._credit_apply(
      v_spend.customer_id, v_valid_total, p_ledger_type, p_reason,
      p_order, NULL, NULL, p_key_prefix || ':' || p_order::text, p_actor, v_spend.id
    );
  END IF;

  RETURN v_valid_total;
END;
$$;
REVOKE ALL ON FUNCTION public._restore_order_credit_allocations(UUID, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 5. Updated admin_adjust_credit: keeps credit_lots in sync with ledger & balance
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_adjust_credit(
  p_customer UUID, p_amount NUMERIC, p_reason TEXT, p_actor UUID, p_key TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ledger_id UUID;
  v_lot       public.credit_lots%ROWTYPE;
  v_left      NUMERIC(12,2);
  v_take      NUMERIC(12,2);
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
  IF p_amount IS NULL OR p_amount = 0 THEN
    RAISE EXCEPTION 'ERR:invalid_amount';
  END IF;

  PERFORM 1 FROM public.customers WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ERR:no_profile'; END IF;
  PERFORM public.reconcile_expired_credits(p_customer);

  -- Idempotent replay check before mutating lots
  SELECT id INTO v_ledger_id FROM public.credit_ledger WHERE idempotency_key = 'adj:' || p_key;
  IF FOUND THEN RETURN v_ledger_id; END IF;

  IF p_amount > 0 THEN
    RETURN public._issue_credit_lot(
      p_customer, round(p_amount, 2), 'admin_adjustment', 'admin_adjustment',
      p_reason, NULL, NULL, NULL, 'adj:' || p_key, p_actor, 90
    );
  END IF;

  -- Negative adjustment: deduct FIFO from active non-expired lots so lots = ledger = balance.
  v_left := round(-p_amount, 2);
  v_ledger_id := public._credit_apply(p_customer, -v_left, 'admin_adjustment', p_reason, NULL, NULL, NULL, 'adj:' || p_key, p_actor, NULL);

  FOR v_lot IN
    SELECT * FROM public.credit_lots
    WHERE customer_id = p_customer AND status = 'active' AND remaining_amount > 0 AND expires_at > now()
    ORDER BY expires_at ASC, issued_at ASC, id ASC
    FOR UPDATE
  LOOP
    EXIT WHEN v_left <= 0;
    v_take := LEAST(v_lot.remaining_amount, v_left);
    UPDATE public.credit_lots
    SET remaining_amount = remaining_amount - v_take,
        status = CASE WHEN remaining_amount - v_take = 0 THEN 'reversed' ELSE 'active' END
    WHERE id = v_lot.id;
    v_left := v_left - v_take;
  END LOOP;

  IF v_left <> 0 THEN
    RAISE EXCEPTION 'ERR:insufficient_credit';
  END IF;
  RETURN v_ledger_id;
END;
$$;

-- ------------------------------------------------------------
-- 6. Updated create_order_secure:
--    - STRICTLY PROHIBITS self-redemption (ERR:self_redemption_not_allowed)
--    - Friend discount = 10% of original subtotal; owner reward = 20% of original subtotal
--    - Deal + coupon + non-expired FIFO credit stacking allowed
--    - Opportunistically expires overdue credits before checking balance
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
  v_reserved        INTEGER;
  v_avail_credit    NUMERIC(12,2) := 0;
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

  PERFORM pg_advisory_xact_lock(hashtextextended(p_customer::text || ':' || p_idempotency_key, 0));

  v_hash := md5(concat_ws('|',
    COALESCE((SELECT jsonb_agg(x ORDER BY x->>'key')::text FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(p_items) = 'array' THEN p_items ELSE '[]'::jsonb END) x), ''),
    v_method, COALESCE(upper(trim(p_coupon_code)), ''), COALESCE(p_deal_id::text, ''),
    COALESCE(round(p_credit_requested, 2)::text, '0'), COALESCE(p_address, ''), COALESCE(p_notes, ''),
    COALESCE(upper(trim(p_payment_reference)), '')));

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

  -- Deal (stacking with coupon is approved by owner)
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

  -- Coupon: row lock + STRICT self-redemption prohibition
  IF p_coupon_code IS NOT NULL AND length(trim(p_coupon_code)) > 0 THEN
    SELECT * INTO v_coupon FROM public.coupons
    WHERE code = upper(trim(p_coupon_code)) AND archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'ERR:invalid_coupon'; END IF;
    IF v_coupon.owner_id = p_customer THEN RAISE EXCEPTION 'ERR:self_redemption_not_allowed'; END IF;
    IF NOT v_coupon.is_active THEN RAISE EXCEPTION 'ERR:coupon_inactive'; END IF;

    SELECT count(*) INTO v_reserved FROM public.coupon_redemptions WHERE coupon_id = v_coupon.id AND status = 'reserved';
    IF v_coupon.times_used + v_reserved >= v_coupon.max_uses THEN RAISE EXCEPTION 'ERR:coupon_used'; END IF;

    v_coupon_pct := (p_config->>'friend_percent')::numeric;
    v_reward_pct := (p_config->>'owner_reward_percent')::numeric;
    IF v_coupon_pct IS NULL OR v_coupon_pct < 0 OR v_coupon_pct > 100 OR v_reward_pct IS NULL OR v_reward_pct < 0 OR v_reward_pct > 100 THEN
      RAISE EXCEPTION 'ERR:invalid_reward_config';
    END IF;
    v_coupon_discount := round(v_subtotal * v_coupon_pct / 100, 2);
  END IF;

  -- Combined deal + coupon discounts capped at subtotal so payable is never negative.
  v_remaining := GREATEST(v_subtotal - v_deal_discount - v_coupon_discount, 0);

  -- Credit: lock customer row, expire overdue lots immediately, spend only non-expired credit FIFO.
  IF COALESCE(p_credit_requested, 0) < 0 THEN RAISE EXCEPTION 'ERR:invalid_credit'; END IF;
  IF COALESCE(p_credit_requested, 0) > 0 THEN
    PERFORM 1 FROM public.customers WHERE id = p_customer FOR UPDATE;
    PERFORM public.reconcile_expired_credits(p_customer);
    SELECT COALESCE(SUM(remaining_amount), 0) INTO v_avail_credit
    FROM public.credit_lots
    WHERE customer_id = p_customer AND status = 'active' AND remaining_amount > 0 AND expires_at > now();
    v_credit := LEAST(round(p_credit_requested, 2), v_avail_credit, v_remaining);
  END IF;

  v_total := v_remaining - v_credit;

  IF v_method = 'jazzcash' AND v_total > 0 AND (p_payment_reference IS NULL OR length(trim(p_payment_reference)) < 6) THEN
    RAISE EXCEPTION 'ERR:payment_reference_required';
  END IF;
  IF v_total = 0 THEN v_method := 'credit'; END IF;

  INSERT INTO public.orders (customer_id, coupon_id, deal_id, subtotal, discount_amount, total, delivery_address, notes,
    payment_method, payment_status, fulfilment_status, coupon_discount, deal_discount, credit_applied, idempotency_key, payment_reference, status, request_hash)
  VALUES (p_customer, CASE WHEN v_coupon.id IS NOT NULL THEN v_coupon.id END, p_deal_id, v_subtotal,
    LEAST(v_deal_discount + v_coupon_discount, v_subtotal) + v_credit, v_total, left(p_address, 500), left(p_notes, 1000),
    v_method, 'pending', 'placed', v_coupon_discount, v_deal_discount, v_credit, p_idempotency_key,
    CASE WHEN v_method = 'jazzcash' THEN upper(trim(p_payment_reference)) END, 'pending', v_hash)
  ON CONFLICT (customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
  RETURNING id INTO v_order_id;

  IF v_order_id IS NULL THEN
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
    VALUES (v_coupon.id, p_customer, v_coupon.owner_id, v_order_id, v_coupon_pct, v_coupon_discount, FALSE,
      v_reward_pct, round(v_subtotal * v_reward_pct / 100, 2), 'reserved')
    RETURNING id INTO v_redemption_id;
  END IF;

  IF v_credit > 0 THEN
    PERFORM public._spend_credit_fifo(p_customer, v_credit, v_order_id, p_customer);
  END IF;

  IF v_method = 'jazzcash' THEN
    INSERT INTO public.payment_transactions (order_id, provider, provider_ref, amount_expected, status)
    VALUES (v_order_id, 'jazzcash', upper(trim(p_payment_reference)), v_total, 'pending');
  END IF;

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

  RETURN jsonb_build_object('order_id', v_order_id, 'subtotal', v_subtotal, 'discount', LEAST(v_deal_discount + v_coupon_discount, v_subtotal) + v_credit,
    'credit_applied', v_credit, 'total', v_total, 'payment_method', v_method,
    'payment_status', CASE WHEN v_total = 0 THEN 'verified' ELSE 'pending' END, 'replayed', FALSE);
END;
$$;

-- ------------------------------------------------------------
-- 7. Updated settle_order_payment: issues 90-day credit lot on verified payment
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.settle_order_payment(
  p_order UUID, p_actor UUID, p_provider_ref TEXT, p_received NUMERIC
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order  public.orders%ROWTYPE;
  v_red    public.coupon_redemptions%ROWTYPE;
  v_reward NUMERIC(12,2) := 0;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ERR:order_not_found'; END IF;

  IF v_order.payment_status = 'verified' THEN
    RETURN jsonb_build_object('order_id', p_order, 'payment_status', 'verified', 'already_settled', TRUE);
  END IF;
  IF v_order.payment_status IN ('cancelled','refunded','partially_refunded','refund_pending','rejected','failed') OR v_order.fulfilment_status = 'cancelled' THEN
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

  UPDATE public.weekly_subscriptions
  SET status = 'active', start_date = (now() AT TIME ZONE 'Asia/Karachi')::date
  WHERE order_id = p_order AND status IN ('pending_payment','pending_verification');

  SELECT * INTO v_red FROM public.coupon_redemptions WHERE order_id = p_order AND status = 'reserved' FOR UPDATE;
  IF FOUND THEN
    UPDATE public.coupon_redemptions SET status = 'redeemed', completed_at = now() WHERE id = v_red.id;
    UPDATE public.coupons
    SET times_used = times_used + 1,
        is_active = (times_used + 1) < max_uses
    WHERE id = v_red.coupon_id;

    -- 20% of original subtotal, valid for 90 days. Never for self-use or zero-cash orders.
    IF NOT v_red.is_self AND v_red.owner_id <> v_red.redeemer_id AND v_red.reward_amount > 0 AND v_order.total > 0 THEN
      PERFORM 1 FROM public.customers WHERE id = v_red.owner_id FOR UPDATE;
      PERFORM public._issue_credit_lot(
        v_red.owner_id, v_red.reward_amount, 'referral_reward', 'referral_reward',
        'Referral reward for order ' || left(p_order::text, 8),
        p_order, v_red.coupon_id, v_red.id,
        'reward:' || v_red.id::text, p_actor, 90
      );
      v_reward := v_red.reward_amount;
    END IF;
  END IF;

  RETURN jsonb_build_object('order_id', p_order, 'payment_status', 'verified', 'reward_issued', v_reward, 'already_settled', FALSE);
END;
$$;

-- ------------------------------------------------------------
-- 8. Updated _release_order_holds: restores original credit lots preserving expiry
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._release_order_holds(p_order UUID, p_actor UUID, p_reason TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.coupon_redemptions SET status = 'released', completed_at = now() WHERE order_id = p_order AND status = 'reserved';
  PERFORM public._restore_order_credit_allocations(p_order, 'credit_released', 'release', COALESCE(p_reason, 'Order cancelled'), p_actor);
  UPDATE public.weekly_subscriptions SET status = 'cancelled'
  WHERE order_id = p_order AND status IN ('pending_payment','pending_verification');
  UPDATE public.payment_transactions SET status = 'failed', updated_at = now() WHERE order_id = p_order AND status IN ('pending','submitted');
END;
$$;

-- ------------------------------------------------------------
-- 9. Updated complete_refund: lot-aware reward reversal + original-expiry credit return
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.complete_refund(
  p_order UUID,
  p_actor UUID,
  p_refund_reference TEXT,
  p_confirmed_amount NUMERIC DEFAULT NULL,
  p_is_provider_webhook BOOLEAN DEFAULT FALSE
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order    public.orders%ROWTYPE;
  v_refund   public.payment_refunds%ROWTYPE;
  v_red      public.coupon_redemptions%ROWTYPE;
  v_reward   public.credit_ledger%ROWTYPE;
  v_lot      public.credit_lots%ROWTYPE;
  v_ref      TEXT := NULLIF(trim(COALESCE(p_refund_reference, '')), '');
  v_amt      NUMERIC(12,2);
  v_rev      NUMERIC(12,2) := 0;
BEGIN
  IF NOT p_is_provider_webhook THEN
    IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM public.admin_users WHERE user_id = p_actor AND is_active) THEN
      RAISE EXCEPTION 'ERR:not_admin';
    END IF;
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ERR:order_not_found'; END IF;

  IF v_order.payment_status = 'refunded' THEN
    RETURN jsonb_build_object('order_id', p_order, 'payment_status', 'refunded', 'already_refunded', TRUE);
  END IF;

  IF v_order.payment_method = 'stripe' AND NOT p_is_provider_webhook THEN
    RAISE EXCEPTION 'ERR:stripe_refund_requires_provider_confirmation';
  END IF;

  IF p_is_provider_webhook THEN
    IF v_order.payment_status NOT IN ('verified', 'refund_pending') THEN
      RAISE EXCEPTION 'ERR:invalid_payment_transition';
    END IF;
    IF v_ref IS NULL THEN RAISE EXCEPTION 'ERR:refund_reference_required'; END IF;
    v_amt := COALESCE(round(p_confirmed_amount, 2), v_order.total);
    SELECT * INTO v_refund FROM public.payment_refunds WHERE order_id = p_order AND status = 'requested' FOR UPDATE;
    IF FOUND THEN
      UPDATE public.payment_refunds
      SET status = 'completed', confirmed_amount = v_amt, refund_reference = left(v_ref, 120),
          completed_by = p_actor, completed_at = now()
      WHERE id = v_refund.id;
    ELSE
      INSERT INTO public.payment_refunds (order_id, provider, expected_amount, confirmed_amount, refund_reference, reason, status, requested_by, completed_by, completed_at)
      VALUES (p_order, COALESCE(v_order.payment_method, 'stripe'), v_order.total, v_amt, left(v_ref, 120), 'Provider-confirmed refund', 'completed', COALESCE(p_actor, v_order.customer_id, p_order), p_actor, now())
      RETURNING * INTO v_refund;
    END IF;
  ELSE
    IF v_order.payment_status <> 'refund_pending' THEN RAISE EXCEPTION 'ERR:refund_not_requested'; END IF;
    SELECT * INTO v_refund FROM public.payment_refunds WHERE order_id = p_order AND status = 'requested' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'ERR:refund_not_requested'; END IF;

    IF v_order.payment_method = 'jazzcash' AND (v_ref IS NULL OR length(v_ref) < 4) THEN
      RAISE EXCEPTION 'ERR:refund_reference_required';
    END IF;

    v_amt := COALESCE(round(p_confirmed_amount, 2), v_refund.expected_amount);
    IF v_amt < v_refund.expected_amount THEN RAISE EXCEPTION 'ERR:amount_mismatch'; END IF;

    UPDATE public.payment_refunds
    SET status = 'completed', confirmed_amount = v_amt, refund_reference = left(v_ref, 120),
        completed_by = p_actor, completed_at = now()
    WHERE id = v_refund.id;
  END IF;

  UPDATE public.orders SET payment_status = 'refunded', fulfilment_status = 'cancelled' WHERE id = p_order;
  UPDATE public.payment_transactions SET status = 'refunded', updated_at = now() WHERE order_id = p_order AND status = 'verified';
  UPDATE public.weekly_subscriptions SET status = 'cancelled' WHERE order_id = p_order AND status IN ('active','paused');

  -- Restore customer's spent credit back to its original credit lots (preserving original expiry).
  PERFORM public._restore_order_credit_allocations(
    p_order, 'credit_refund', 'refund-credit',
    'Refund of credit used: ' || COALESCE(v_refund.reason, 'Order refunded'), p_actor
  );

  -- Referral reward reversal: inspect the SPECIFIC originating credit lot.
  -- Never deduct an already-expired lot twice; never deduct unrelated credits; flag spent rewards for manual review.
  SELECT * INTO v_red FROM public.coupon_redemptions WHERE order_id = p_order AND status = 'redeemed' FOR UPDATE;
  IF FOUND THEN
    SELECT * INTO v_reward FROM public.credit_ledger WHERE redemption_id = v_red.id AND type = 'referral_reward';
    IF FOUND THEN
      PERFORM 1 FROM public.customers WHERE id = v_red.owner_id FOR UPDATE;
      PERFORM public.reconcile_expired_credits(v_red.owner_id);

      SELECT * INTO v_lot FROM public.credit_lots WHERE redemption_id = v_red.id FOR UPDATE;
      IF FOUND THEN
        IF v_lot.status = 'expired' AND v_lot.remaining_amount = 0 THEN
          -- Already expired and deducted via expiration ledger entry: do NOT deduct again.
          UPDATE public.coupon_redemptions
          SET reward_reversal_status = 'already_expired', unrecovered_reward_amount = 0
          WHERE id = v_red.id;
        ELSIF v_lot.remaining_amount = v_lot.original_amount AND v_lot.status = 'active' THEN
          -- Completely unspent: reverse the entire lot cleanly.
          UPDATE public.credit_lots SET remaining_amount = 0, status = 'reversed' WHERE id = v_lot.id;
          PERFORM public._credit_apply(
            v_red.owner_id, -v_lot.original_amount, 'reward_reversal',
            'Reward reversed: order refunded', p_order, v_red.coupon_id, v_red.id,
            'reward-reversal:' || v_red.id::text, p_actor, v_reward.id
          );
          UPDATE public.coupon_redemptions
          SET reward_reversal_status = 'reversed', unrecovered_reward_amount = 0
          WHERE id = v_red.id;
        ELSE
          -- Partially or fully spent: recover ONLY any unspent remainder of THIS lot; flag the unrecovered amount for manual review.
          v_rev := CASE WHEN v_lot.status = 'active' AND v_lot.remaining_amount > 0 THEN v_lot.remaining_amount ELSE 0 END;
          IF v_rev > 0 THEN
            UPDATE public.credit_lots SET remaining_amount = 0, status = 'reversed' WHERE id = v_lot.id;
            PERFORM public._credit_apply(
              v_red.owner_id, -v_rev, 'reward_reversal',
              'Partial reward reversed (remainder spent): order refunded', p_order, v_red.coupon_id, v_red.id,
              'reward-reversal:' || v_red.id::text, p_actor, v_reward.id
            );
          END IF;
          UPDATE public.coupon_redemptions
          SET reward_reversal_status = 'needs_owner_review',
              unrecovered_reward_amount = GREATEST(v_lot.original_amount - v_rev, 0)
          WHERE id = v_red.id;
        END IF;
      END IF;
    END IF;
  END IF;

  INSERT INTO public.order_status_history (order_id, kind, from_status, to_status, actor_id, reason)
  VALUES (p_order, 'payment', v_order.payment_status, 'refunded', p_actor, COALESCE(v_ref, v_refund.reason));

  RETURN jsonb_build_object(
    'order_id', p_order,
    'refund_id', v_refund.id,
    'payment_status', 'refunded',
    'confirmed_amount', v_amt,
    'refund_reference', v_ref,
    'already_refunded', FALSE
  );
END;
$$;

-- ------------------------------------------------------------
-- 10. Customer credit summary helper (reconciles expired lots first)
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_customer_credit_summary(p_customer UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_avail   NUMERIC(12,2) := 0;
  v_active  JSONB := '[]'::jsonb;
  v_expired JSONB := '[]'::jsonb;
BEGIN
  IF p_customer IS NULL THEN RAISE EXCEPTION 'ERR:unauthenticated'; END IF;
  PERFORM public.reconcile_expired_credits(p_customer);

  SELECT COALESCE(SUM(remaining_amount), 0) INTO v_avail
  FROM public.credit_lots
  WHERE customer_id = p_customer AND status = 'active' AND remaining_amount > 0 AND expires_at > now();

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'original_amount', original_amount, 'remaining_amount', remaining_amount,
    'issued_at', issued_at, 'expires_at', expires_at, 'source', source
  ) ORDER BY expires_at ASC, issued_at ASC), '[]'::jsonb)
  INTO v_active
  FROM public.credit_lots
  WHERE customer_id = p_customer AND status = 'active' AND remaining_amount > 0 AND expires_at > now();

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'original_amount', original_amount, 'issued_at', issued_at, 'expires_at', expires_at, 'source', source
  ) ORDER BY expires_at DESC), '[]'::jsonb)
  INTO v_expired
  FROM (
    SELECT id, original_amount, issued_at, expires_at, source
    FROM public.credit_lots
    WHERE customer_id = p_customer AND status = 'expired'
    ORDER BY expires_at DESC
    LIMIT 10
  ) e;

  RETURN jsonb_build_object('available_credit', v_avail, 'active_lots', v_active, 'expired_lots', v_expired);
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
    'public.reconcile_expired_credits(uuid,integer)',
    'public.get_customer_credit_summary(uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';

