-- ============================================================
-- 008_review_followups.sql
-- Additive follow-up migration addressing independent review findings:
--   1. Concurrent webhook event claiming + crash recovery (claim_webhook_event)
--   2. Two-step refund lifecycle (refund_pending + payment_refunds + request_refund + complete_refund)
--   3. Atomic JazzCash proof registration & max-proof enforcement (register_payment_proof)
--   4. Atomic coupon creation & max-active-coupon enforcement (create_coupon_secure)
--
-- Requires 004_security_foundation.sql and 005_financial_core.sql.
-- Additive and re-runnable. Never deletes customer data or alters historical balances.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Extend orders.payment_status to include 'refund_pending'
-- ------------------------------------------------------------
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_payment_status_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_payment_status_check
  CHECK (payment_status IN (
    'pending','proof_submitted','under_review','verified','refund_pending',
    'failed','rejected','cancelled','refunded','partially_refunded'
  ));

-- ------------------------------------------------------------
-- 2. payment_refunds: separates refund initiation from actual money return
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payment_refunds (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  order_id          UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  provider          TEXT NOT NULL CHECK (provider IN ('jazzcash','cod','stripe','credit')),
  expected_amount   NUMERIC(12,2) NOT NULL CHECK (expected_amount >= 0),
  confirmed_amount  NUMERIC(12,2) CHECK (confirmed_amount IS NULL OR confirmed_amount >= 0),
  refund_reference  TEXT,
  reason            TEXT NOT NULL CHECK (length(trim(reason)) >= 5),
  status            TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','completed','cancelled')),
  requested_by      UUID NOT NULL,
  completed_by      UUID,
  requested_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_payment_refunds_order ON public.payment_refunds (order_id, requested_at DESC);
-- At most one active (requested or completed) refund per order.
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_refunds_active_order
  ON public.payment_refunds (order_id) WHERE status IN ('requested','completed');

ALTER TABLE public.payment_refunds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_refunds FROM PUBLIC, anon, authenticated;

-- Step 1: initiate a refund (does NOT mark the order 'refunded' or reverse rewards yet).
CREATE OR REPLACE FUNCTION public.request_refund(
  p_order UUID,
  p_actor UUID,
  p_reason TEXT,
  p_expected_amount NUMERIC DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order   public.orders%ROWTYPE;
  v_refund  public.payment_refunds%ROWTYPE;
  v_amt     NUMERIC(12,2);
  v_prov    TEXT;
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM public.admin_users WHERE user_id = p_actor AND is_active) THEN
    RAISE EXCEPTION 'ERR:not_admin';
  END IF;
  IF p_reason IS NULL OR length(trim(p_reason)) < 5 THEN
    RAISE EXCEPTION 'ERR:reason_required';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ERR:order_not_found'; END IF;

  IF v_order.payment_status = 'refunded' THEN
    RAISE EXCEPTION 'ERR:already_refunded';
  END IF;
  IF v_order.payment_status = 'refund_pending' THEN
    SELECT * INTO v_refund FROM public.payment_refunds WHERE order_id = p_order AND status = 'requested';
    RETURN jsonb_build_object(
      'order_id', p_order,
      'refund_id', v_refund.id,
      'expected_amount', COALESCE(v_refund.expected_amount, v_order.total),
      'payment_status', 'refund_pending',
      'already_requested', TRUE
    );
  END IF;
  IF v_order.payment_status <> 'verified' THEN
    RAISE EXCEPTION 'ERR:invalid_payment_transition';
  END IF;

  v_amt := COALESCE(round(p_expected_amount, 2), v_order.total);
  IF v_amt < 0 OR v_amt > v_order.total THEN
    RAISE EXCEPTION 'ERR:invalid_amount';
  END IF;
  v_prov := COALESCE(v_order.payment_method, 'cod');

  INSERT INTO public.payment_refunds (order_id, provider, expected_amount, reason, status, requested_by)
  VALUES (p_order, v_prov, v_amt, left(trim(p_reason), 300), 'requested', p_actor)
  RETURNING * INTO v_refund;

  UPDATE public.orders SET payment_status = 'refund_pending' WHERE id = p_order;

  INSERT INTO public.order_status_history (order_id, kind, from_status, to_status, actor_id, reason)
  VALUES (p_order, 'payment', 'verified', 'refund_pending', p_actor, left(trim(p_reason), 300));

  RETURN jsonb_build_object(
    'order_id', p_order,
    'refund_id', v_refund.id,
    'expected_amount', v_amt,
    'payment_status', 'refund_pending',
    'already_requested', FALSE
  );
END;
$$;

-- Step 2: complete a refund AFTER actual money return is confirmed (manual JazzCash/COD with reference,
-- or provider-confirmed Stripe webhook). Reverses rewards & returns spent credit atomically, once.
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
  v_order     public.orders%ROWTYPE;
  v_refund    public.payment_refunds%ROWTYPE;
  v_red       public.coupon_redemptions%ROWTYPE;
  v_reward    public.credit_ledger%ROWTYPE;
  v_spend     public.credit_ledger%ROWTYPE;
  v_owner_bal NUMERIC(12,2);
  v_ref       TEXT := NULLIF(trim(COALESCE(p_refund_reference, '')), '');
  v_amt       NUMERIC(12,2);
BEGIN
  IF NOT p_is_provider_webhook THEN
    IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM public.admin_users WHERE user_id = p_actor AND is_active) THEN
      RAISE EXCEPTION 'ERR:not_admin';
    END IF;
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ERR:order_not_found'; END IF;

  IF v_order.payment_status = 'refunded' THEN
    RETURN jsonb_build_object('order_id', p_order, 'payment_status', 'refunded', 'already_refunded', TRUE);
  END IF;

  -- Stripe refunds must NEVER be marked completed without provider confirmation.
  IF v_order.payment_method = 'stripe' AND NOT p_is_provider_webhook THEN
    RAISE EXCEPTION 'ERR:stripe_refund_requires_provider_confirmation';
  END IF;

  IF p_is_provider_webhook THEN
    IF v_order.payment_status NOT IN ('verified', 'refund_pending') THEN
      RAISE EXCEPTION 'ERR:invalid_payment_transition';
    END IF;
    IF v_ref IS NULL THEN
      RAISE EXCEPTION 'ERR:refund_reference_required';
    END IF;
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
    IF v_order.payment_status <> 'refund_pending' THEN
      RAISE EXCEPTION 'ERR:refund_not_requested';
    END IF;
    SELECT * INTO v_refund FROM public.payment_refunds WHERE order_id = p_order AND status = 'requested' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'ERR:refund_not_requested'; END IF;

    IF v_order.payment_method = 'jazzcash' AND (v_ref IS NULL OR length(v_ref) < 4) THEN
      RAISE EXCEPTION 'ERR:refund_reference_required';
    END IF;

    v_amt := COALESCE(round(p_confirmed_amount, 2), v_refund.expected_amount);
    IF v_amt < v_refund.expected_amount THEN
      RAISE EXCEPTION 'ERR:amount_mismatch';
    END IF;

    UPDATE public.payment_refunds
    SET status = 'completed', confirmed_amount = v_amt, refund_reference = left(v_ref, 120),
        completed_by = p_actor, completed_at = now()
    WHERE id = v_refund.id;
  END IF;

  UPDATE public.orders SET payment_status = 'refunded', fulfilment_status = 'cancelled' WHERE id = p_order;
  UPDATE public.payment_transactions SET status = 'refunded', updated_at = now() WHERE order_id = p_order AND status = 'verified';
  UPDATE public.weekly_subscriptions SET status = 'cancelled' WHERE order_id = p_order AND status IN ('active','paused');

  -- Return spent credit to the customer (idempotent via ledger key).
  SELECT * INTO v_spend FROM public.credit_ledger WHERE order_id = p_order AND type = 'credit_spent';
  IF FOUND THEN
    PERFORM public._credit_apply(v_spend.customer_id, -v_spend.amount, 'credit_refund',
      'Refund of credit used: ' || COALESCE(v_refund.reason, 'Order refunded'),
      p_order, NULL, NULL, 'refund-credit:' || p_order::text, p_actor, v_spend.id);
  END IF;

  -- Reverse referral reward only if owner still holds the credit; otherwise flag for owner review.
  SELECT * INTO v_red FROM public.coupon_redemptions WHERE order_id = p_order AND status = 'redeemed';
  IF FOUND THEN
    SELECT * INTO v_reward FROM public.credit_ledger WHERE redemption_id = v_red.id AND type = 'referral_reward';
    IF FOUND THEN
      SELECT account_credit INTO v_owner_bal FROM public.customers WHERE id = v_red.owner_id FOR UPDATE;
      IF v_owner_bal >= v_reward.amount THEN
        PERFORM public._credit_apply(v_red.owner_id, -v_reward.amount, 'reward_reversal',
          'Reward reversed: order refunded', p_order, v_red.coupon_id, v_red.id,
          'reward-reversal:' || v_red.id::text, p_actor, v_reward.id);
        UPDATE public.coupon_redemptions SET reward_reversal_status = 'reversed' WHERE id = v_red.id;
      ELSE
        UPDATE public.coupon_redemptions SET reward_reversal_status = 'needs_owner_review' WHERE id = v_red.id;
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

-- Legacy single-step refund_order now refuses to fake-complete external cash/card refunds directly.
CREATE OR REPLACE FUNCTION public.refund_order(p_order UUID, p_actor UUID, p_reason TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'ERR:use_two_step_refund';
END;
$$;

-- ------------------------------------------------------------
-- 3. Atomic JazzCash proof registration + max-proof enforcement + state transition
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.register_payment_proof(
  p_order UUID,
  p_customer UUID,
  p_storage_path TEXT,
  p_mime_type TEXT,
  p_size_bytes INTEGER,
  p_sha256 TEXT,
  p_max_proofs INTEGER DEFAULT 3
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order  public.orders%ROWTYPE;
  v_count  INTEGER;
  v_id     UUID;
BEGIN
  IF p_max_proofs IS NULL OR p_max_proofs < 1 OR p_max_proofs > 10 THEN
    RAISE EXCEPTION 'ERR:invalid_amount';
  END IF;

  -- Lock the order row so concurrent uploads for the same order are strictly serialised.
  SELECT * INTO v_order FROM public.orders WHERE id = p_order AND customer_id = p_customer FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ERR:order_not_found'; END IF;
  IF v_order.payment_method <> 'jazzcash' THEN RAISE EXCEPTION 'ERR:invalid_payment_method'; END IF;
  IF v_order.payment_status NOT IN ('pending','proof_submitted') THEN RAISE EXCEPTION 'ERR:invalid_payment_transition'; END IF;

  SELECT count(*)::int INTO v_count FROM public.payment_proofs WHERE order_id = p_order;
  IF v_count >= p_max_proofs THEN RAISE EXCEPTION 'ERR:max_proofs_exceeded'; END IF;

  INSERT INTO public.payment_proofs (order_id, customer_id, storage_path, mime_type, size_bytes, sha256)
  VALUES (p_order, p_customer, p_storage_path, p_mime_type, p_size_bytes, p_sha256)
  RETURNING id INTO v_id;

  UPDATE public.orders SET payment_status = 'proof_submitted' WHERE id = p_order;
  UPDATE public.payment_transactions SET status = 'submitted', updated_at = now() WHERE order_id = p_order AND status = 'pending';
  UPDATE public.weekly_subscriptions SET status = 'pending_verification' WHERE order_id = p_order AND status = 'pending_payment';

  INSERT INTO public.order_status_history (order_id, kind, from_status, to_status, actor_id, reason)
  VALUES (p_order, 'payment', v_order.payment_status, 'proof_submitted', p_customer, 'Payment proof stored');

  RETURN jsonb_build_object('proof_id', v_id, 'order_id', p_order, 'payment_status', 'proof_submitted', 'proof_count', v_count + 1);
END;
$$;

-- ------------------------------------------------------------
-- 4. Atomic coupon creation + max-active-coupon enforcement
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_coupon_secure(
  p_owner UUID,
  p_code TEXT,
  p_friend_discount_percent NUMERIC,
  p_owner_reward_amount NUMERIC,
  p_max_active INTEGER DEFAULT 20
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count  INTEGER;
  v_coupon public.coupons%ROWTYPE;
BEGIN
  IF p_owner IS NULL THEN RAISE EXCEPTION 'ERR:unauthenticated'; END IF;
  IF p_code IS NULL OR length(trim(p_code)) < 5 OR length(trim(p_code)) > 30 THEN
    RAISE EXCEPTION 'ERR:invalid_coupon';
  END IF;
  IF p_max_active IS NULL OR p_max_active < 1 OR p_max_active > 100 THEN
    RAISE EXCEPTION 'ERR:invalid_amount';
  END IF;

  -- Lock the owner row so concurrent coupon generation requests cannot bypass the active limit.
  PERFORM 1 FROM public.customers WHERE id = p_owner FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ERR:no_profile'; END IF;

  SELECT count(*)::int INTO v_count
  FROM public.coupons
  WHERE owner_id = p_owner AND is_active = TRUE AND archived_at IS NULL;

  IF v_count >= p_max_active THEN
    RAISE EXCEPTION 'ERR:max_active_coupons';
  END IF;

  INSERT INTO public.coupons (code, owner_id, friend_discount_percent, owner_reward_amount, max_uses, times_used, is_active)
  VALUES (upper(trim(p_code)), p_owner, p_friend_discount_percent, p_owner_reward_amount, 1, 0, TRUE)
  RETURNING * INTO v_coupon;

  RETURN jsonb_build_object(
    'id', v_coupon.id,
    'code', v_coupon.code,
    'friend_discount_percent', v_coupon.friend_discount_percent,
    'owner_reward_amount', v_coupon.owner_reward_amount,
    'max_uses', v_coupon.max_uses,
    'times_used', v_coupon.times_used,
    'is_active', v_coupon.is_active,
    'created_at', v_coupon.created_at
  );
END;
$$;

-- ------------------------------------------------------------
-- 5. Concurrent webhook claiming + stale-processing recovery
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_webhook_event(
  p_provider TEXT,
  p_event_id TEXT,
  p_event_type TEXT,
  p_stale_seconds INTEGER DEFAULT 300
) RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.webhook_events%ROWTYPE;
BEGIN
  IF p_provider IS NULL OR p_event_id IS NULL OR length(p_event_id) = 0 THEN
    RAISE EXCEPTION 'ERR:invalid_webhook_event';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_provider || ':' || p_event_id, 0));

  SELECT * INTO v_row FROM public.webhook_events WHERE provider = p_provider AND event_id = p_event_id FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.webhook_events (provider, event_id, event_type, status, received_at)
    VALUES (p_provider, p_event_id, p_event_type, 'processing', now());
    RETURN 'claimed';
  END IF;

  IF v_row.status IN ('processed', 'ignored') THEN
    RETURN 'duplicate';
  END IF;

  IF v_row.status = 'processing' AND v_row.received_at > now() - make_interval(secs => GREATEST(p_stale_seconds, 10)) THEN
    RETURN 'in_progress';
  END IF;

  -- Failed or stale (> stale_seconds) processing: safely reclaim for retry.
  UPDATE public.webhook_events
  SET status = 'processing', event_type = p_event_type, safe_error = NULL, received_at = now(), processed_at = NULL
  WHERE id = v_row.id;
  RETURN 'claimed';
END;
$$;

-- ------------------------------------------------------------
-- 6. Privileges: service_role ONLY
-- ------------------------------------------------------------
DO $$
DECLARE
  f TEXT;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.request_refund(uuid,uuid,text,numeric)',
    'public.complete_refund(uuid,uuid,text,numeric,boolean)',
    'public.register_payment_proof(uuid,uuid,text,text,integer,text,integer)',
    'public.create_coupon_secure(uuid,text,numeric,numeric,integer)',
    'public.claim_webhook_event(text,text,text,integer)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';

