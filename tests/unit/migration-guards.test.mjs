// Static guard on the AUTHORITATIVE migration files: every security-critical statement must be present.
// If a mutation experiment (or a careless edit) ever leaves a weakened migration behind, this fails.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const sql = (f) => readFileSync(new URL(`../../supabase/migrations/${f}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const m4 = sql('004_security_foundation.sql')
const m5 = sql('005_financial_core.sql')
const m8 = sql('008_review_followups.sql')
const m9 = sql('009_approved_reward_rules.sql')
const has = (text, needle, label) => assert.ok(text.includes(needle), `missing: ${label}`)

describe('migration integrity (authoritative files, not copies)', () => {
  test('order idempotency: advisory lock, fingerprint, conflict error, unique index, ON CONFLICT', () => {
    has(m5, "PERFORM pg_advisory_xact_lock(hashtextextended(p_customer::text || ':' || p_idempotency_key, 0));", 'advisory lock')
    has(m5, 'IF v_existing.request_hash IS NOT NULL AND v_existing.request_hash <> v_hash THEN', 'hash conflict check')
    has(m5, "RAISE EXCEPTION 'ERR:idempotency_conflict'", 'idempotency_conflict error')
    has(m5, 'CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_idempotency ON public.orders (customer_id, idempotency_key)', 'idempotency unique index')
    has(m5, 'ON CONFLICT (customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING', 'insert-race fallback')
  })
  test('coupon: row lock, reservation count, single order per redemption', () => {
    has(m5, 'AND archived_at IS NULL FOR UPDATE;', 'coupon FOR UPDATE')
    has(m5, "IF v_coupon.times_used + v_reserved >= v_coupon.max_uses THEN RAISE EXCEPTION 'ERR:coupon_used'", 'max-use check incl. reservations')
    has(m5, 'UNIQUE (order_id)', 'one redemption per order')
  })
  test('credit: atomic guarded update, ledger, unique reward + release, balance row lock', () => {
    has(m5, 'WHERE id = p_customer AND account_credit + p_amount >= 0;', 'atomic non-negative update')
    has(m5, "SELECT account_credit INTO v_balance FROM public.customers WHERE id = p_customer FOR UPDATE;", 'balance row lock at checkout')
    has(m5, "CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_reward_once ON public.credit_ledger (redemption_id) WHERE type = 'referral_reward';", 'reward-once index')
    has(m5, "CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_release_once", 'release-once index')
    has(m5, 'idempotency_key TEXT UNIQUE', 'ledger idempotency key unique')
    has(m4, "'customers_credit_nonneg'", 'non-negative balance CHECK')
    has(m5, 'CREATE TRIGGER credit_ledger_immutable', 'ledger append-only trigger')
  })
  test('settlement: reward only for real cash, once; amount check; row lock on order', () => {
    has(m5, 'IF NOT v_red.is_self AND v_red.reward_amount > 0 AND v_order.total > 0 THEN', 'reward guard')
    has(m5, 'IF p_received IS NOT NULL AND p_received < v_order.total THEN', 'received amount check')
    has(m5, "SELECT * INTO v_order FROM public.orders WHERE id = p_order FOR UPDATE;", 'order row lock')
    has(m5, "'reward:' || v_red.id::text", 'reward idempotency key')
  })
  test('authorisation inside functions and privileges', () => {
    has(m5, "IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM public.admin_users WHERE user_id = p_actor AND is_active) THEN\n    RAISE EXCEPTION 'ERR:not_admin';\n  END IF;\n  IF p_reason IS NULL", 'admin_adjust_credit admin check')
    has(m5, "EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);", 'service_role-only grant')
    assert.ok(!/GRANT EXECUTE ON FUNCTION[^;]*TO[^;]*(authenticated|anon|PUBLIC)/i.test(m5.replace(/REVOKE[^;]*;/g, '')), 'no GRANT EXECUTE to anon/authenticated/PUBLIC in 005')
    has(m4, 'REVOKE ALL ON FUNCTION public.increment_credit(UUID, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;', 'increment_credit revoked')
    has(m4, 'GRANT UPDATE (name, phone, address, avatar_url) ON public.customers TO authenticated;', 'customers column grant')
    has(m5, "EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', r.sig);", 'trigger functions revoked')
  })
  test('RLS: no permissive or FOR ALL policies were left behind in 004/005', () => {
    assert.ok(!/USING\s*\(\s*(TRUE|true)\s*\)\s*;/.test(m4.replace(/DROP POLICY[^;]*;/g, '')), 'USING (true) policy in 004')
    has(m4, "CREATE POLICY weekly_subscriptions_select_own ON public.weekly_subscriptions\n  FOR SELECT TO authenticated USING (customer_id IS NOT NULL AND customer_id = auth.uid());", 'subscriptions policy')
    has(m4, 'ALTER TABLE public.admin_users ENABLE ROW LEVEL SECURITY;', 'admin_users RLS')
    has(m4, 'REVOKE ALL ON public.admin_users FROM PUBLIC, anon, authenticated;', 'admin_users revoked')
  })
  test('SECURITY DEFINER functions all pin search_path', () => {
    for (const [name, text] of [['004', m4], ['005', m5], ['008', m8], ['009', m9]]) {
      const blocks = text.split(/CREATE OR REPLACE FUNCTION/).slice(1)
      for (const b of blocks) {
        const header = b.split('$$')[0]
        if (/SECURITY DEFINER/.test(header)) assert.ok(/SET search_path = public, pg_temp/.test(header), `${name}: SECURITY DEFINER function without fixed search_path: ${header.slice(0, 60)}`)
      }
    }
  })
  test('008 follow-up RPCs: two-step refunds, atomic proof/coupon limits, webhook claiming, service_role-only grants', () => {
    has(m8, 'CREATE TABLE IF NOT EXISTS public.payment_refunds', 'payment_refunds table')
    has(m8, 'REVOKE ALL ON public.payment_refunds FROM PUBLIC, anon, authenticated;', 'payment_refunds revoked')
    has(m8, "RAISE EXCEPTION 'ERR:stripe_refund_requires_provider_confirmation';", 'Stripe refund provider check')
    has(m8, "RAISE EXCEPTION 'ERR:use_two_step_refund';", 'single-step refund disabled')
    has(m8, 'SELECT * INTO v_order FROM public.orders WHERE id = p_order AND customer_id = p_customer FOR UPDATE;', 'atomic proof order lock')
    has(m8, 'PERFORM 1 FROM public.customers WHERE id = p_owner FOR UPDATE;', 'atomic coupon owner lock')
    has(m8, "PERFORM pg_advisory_xact_lock(hashtextextended(p_provider || ':' || p_event_id, 0));", 'webhook claim advisory lock')
    has(m8, "EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);", '008 service_role grants')
    assert.ok(!/GRANT EXECUTE ON FUNCTION[^;]*TO[^;]*(authenticated|anon|PUBLIC)/i.test(m8.replace(/REVOKE[^;]*;/g, '')), 'no GRANT EXECUTE to anon/authenticated/PUBLIC in 008')
  })
  test('009 approved reward rules: no self-redemption, credit_lots/allocations, 90d expiry, FIFO, service_role-only grants', () => {
    has(m9, 'CREATE TABLE IF NOT EXISTS public.credit_lots', 'credit_lots table')
    has(m9, 'CREATE TABLE IF NOT EXISTS public.credit_allocations', 'credit_allocations table')
    has(m9, "IF v_coupon.owner_id = p_customer THEN RAISE EXCEPTION 'ERR:self_redemption_not_allowed'; END IF;", 'DB-enforced self-redemption prohibition')
    has(m9, 'ORDER BY expires_at ASC, issued_at ASC, id ASC', 'FIFO earliest-expiry spending')
    has(m9, 'CREATE OR REPLACE FUNCTION public.reconcile_expired_credits', 'idempotent expiry reconciliation')
    has(m9, "EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);", '009 service_role grants')
    assert.ok(!/GRANT EXECUTE ON FUNCTION[^;]*TO[^;]*(authenticated|anon|PUBLIC)/i.test(m9.replace(/REVOKE[^;]*;/g, '')), 'no GRANT EXECUTE to anon/authenticated/PUBLIC in 009')
  })
  test('no leftover mutation fixtures anywhere in the repository sources', () => {
    for (const f of ['004_security_foundation.sql', '005_financial_core.sql', '006_catalog_seed.sql', '007_storage_payment_proofs.sql', '008_review_followups.sql', '009_approved_reward_rules.sql']) {
      assert.ok(!/--\s*(MUTATION|MUTANT)|TODO: remove/i.test(sql(f)), `${f} contains a mutation marker`)
    }
  })
})
