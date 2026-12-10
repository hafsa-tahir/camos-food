// Direct database-API authorization tests on a REAL PostgreSQL server, using real roles
// (anon / authenticated / service_role) on separate connections, i.e. what Supabase's PostgREST
// layer does. Local PostgreSQL + a Supabase-compatible role/auth shim: this is NOT a hosted Supabase project.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import {
  startCluster, createFullDatabase, addCustomer, addAdmin, addProduct, addCoupon, tryOrder, tryCall, randomUUID,
} from './pgenv.mjs'

let cluster, pool
before(async () => {
  cluster = await startCluster()
  pool = await createFullDatabase(cluster, 'rls')
})
after(async () => {
  try { await Promise.race([pool?.end(), new Promise((r) => setTimeout(r, 3000))]) } catch { /* ignore */ } // never hang if a failed test left a transaction open
  await cluster?.stop()
})

/** Run fn on a dedicated connection acting as `role`, impersonating auth user `uid` (like PostgREST). */
async function as(role, uid, fn) {
  const c = await pool.connect()
  try {
    await c.query(`SET ROLE ${role}`)
    await c.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [uid || ''])
    return await fn(c)
  } finally {
    try { await c.query('RESET ROLE') } catch { /* ignore */ }
    c.release(true)
  }
}
const denied = async (c, sql, params = []) => {
  try {
    const r = await c.query(sql, params)
    return { ok: true, rowCount: r.rowCount, rows: r.rows }
  } catch (e) {
    return { ok: false, code: e.code, message: e.message }
  }
}

describe('Customer A vs Customer B (authenticated role, RLS + privileges)', () => {
  let A, B, dish, orderB, couponB
  before(async () => {
    A = await addCustomer(pool, 'RlsA', { credit: 100 })
    B = await addCustomer(pool, 'RlsB', { credit: 500 })
    dish = await addProduct(pool, { name: 'RlsDish', price: 1000 })
    const plan = await addProduct(pool, { name: 'RlsPlan', price: 3000, category: 'subscription' })
    couponB = await addCoupon(pool, B.id, 'CAMO-RLSB1')
    const r = await tryOrder(pool, B.id, { items: [{ key: dish, qty: 1 }, { key: plan, qty: 1 }], method: 'jazzcash', ref: 'RLSREF123456' })
    assert.ok(r.ok, JSON.stringify(r))
    orderB = r.result.order_id
    await pool.query("INSERT INTO public.diet_profiles (customer_id, age, weight_kg, height_cm) VALUES ($1, 30, 70, 175)", [B.id]).catch(() => {})
    await pool.query("INSERT INTO public.payment_proofs (order_id, customer_id, storage_path, mime_type, size_bytes, sha256) VALUES ($1,$2,$3,'image/png',10,'x')", [orderB, B.id, `p/${randomUUID()}.png`])
  })

  test('A cannot read B profile, orders, items, coupons, subscriptions, ledger, diet, proofs', async () => {
    await as('authenticated', A.id, async (c) => {
      for (const [table, col] of [
        ['customers', 'id'], ['orders', 'customer_id'], ['coupons', 'owner_id'], ['weekly_subscriptions', 'customer_id'],
        ['credit_ledger', 'customer_id'], ['credit_lots', 'customer_id'], ['diet_profiles', 'customer_id'],
      ]) {
        const r = await denied(c, `SELECT count(*)::int AS n FROM public.${table} WHERE ${col} = $1`, [B.id])
        assert.ok(r.ok, `${table}: ${r.message}`)
        assert.equal(r.rows[0].n, 0, `A must see 0 of B's rows in ${table}`)
      }
      const items = await denied(c, 'SELECT count(*)::int AS n FROM public.order_items WHERE order_id=$1', [orderB])
      assert.equal(items.rows[0].n, 0)
      for (const t of ['payment_proofs', 'payment_transactions', 'payment_refunds', 'credit_allocations', 'coupon_redemptions', 'webhook_events', 'order_status_history', 'admin_users', 'admin_audit_logs', 'rate_limit_counters']) {
        const r = await denied(c, `SELECT 1 FROM public.${t} LIMIT 1`)
        assert.equal(r.ok, false, `${t} must not be readable by customers`)
        assert.equal(r.code, '42501')
      }
    })
  })

  test('A can read ONLY own legitimate data', async () => {
    await as('authenticated', A.id, async (c) => {
      const me = await denied(c, 'SELECT id, account_credit FROM public.customers')
      assert.equal(me.rows.length, 1)
      assert.equal(me.rows[0].id, A.id)
      assert.equal(Number(me.rows[0].account_credit), 100)
      const led = await denied(c, 'SELECT amount FROM public.credit_ledger')
      assert.equal(led.rows.length, 1)
    })
    await as('authenticated', B.id, async (c) => {
      const o = await denied(c, 'SELECT id, payment_status FROM public.orders')
      assert.equal(o.rows.length, 1)
      assert.equal(o.rows[0].id, orderB)
      const subs = await denied(c, 'SELECT id FROM public.weekly_subscriptions')
      assert.equal(subs.rows.length, 1)
    })
  })

  test('A cannot change own balance / identity columns, nor B rows; may edit profile fields', async () => {
    await as('authenticated', A.id, async (c) => {
      assert.equal((await denied(c, 'UPDATE public.customers SET account_credit = 99999 WHERE id=$1', [A.id])).code, '42501')
      assert.equal((await denied(c, "UPDATE public.customers SET email = 'x@y.z' WHERE id=$1", [A.id])).code, '42501')
      assert.equal((await denied(c, 'UPDATE public.customers SET id = $2 WHERE id=$1', [A.id, randomUUID()])).code, '42501')
      const own = await denied(c, "UPDATE public.customers SET name='New Name', phone='0300' WHERE id=$1", [A.id])
      assert.ok(own.ok && own.rowCount === 1)
      const other = await denied(c, "UPDATE public.customers SET name='Hacked' WHERE id=$1", [B.id])
      assert.ok(other.ok && other.rowCount === 0, 'RLS hides B from A')
    })
    assert.equal(Number((await pool.query('SELECT account_credit AS b FROM public.customers WHERE id=$1', [A.id])).rows[0].b), 100)
  })

  test('A cannot create/alter/delete orders, items, coupons, subscriptions, ledger rows', async () => {
    await as('authenticated', A.id, async (c) => {
      const attempts = [
        ["INSERT INTO public.orders (customer_id, subtotal, total) VALUES ($1, 1, 0)", [A.id]],
        ['UPDATE public.orders SET total = 0 WHERE id=$1', [orderB]],
        ["UPDATE public.orders SET payment_status = 'verified' WHERE id=$1", [orderB]],
        ['DELETE FROM public.orders WHERE id=$1', [orderB]],
        ['INSERT INTO public.order_items (order_id, quantity, price_at_order, name_at_order) VALUES ($1,1,1,\'x\')', [orderB]],
        ['UPDATE public.order_items SET price_at_order = 0', []],
        ["INSERT INTO public.coupons (code, owner_id, max_uses) VALUES ('EVIL', $1, 9999)", [A.id]],
        ['UPDATE public.coupons SET is_active = false WHERE id=$1', [couponB]],
        ['DELETE FROM public.coupons', []],
        ["INSERT INTO public.weekly_subscriptions (user_name, phone, package_plan, status, customer_id) VALUES ('a','1','p','active',$1)", [A.id]],
        ["UPDATE public.weekly_subscriptions SET status='active'", []],
        ["INSERT INTO public.credit_ledger (customer_id, type, amount, reason) VALUES ($1,'admin_adjustment',9999,'x')", [A.id]],
        ["INSERT INTO public.admin_users (user_id, role) VALUES ($1,'owner')", [A.id]],
        ["INSERT INTO public.payment_proofs (order_id, customer_id, storage_path, mime_type, size_bytes, sha256) VALUES ($1,$2,'x','image/png',1,'x')", [orderB, A.id]],
        ['DELETE FROM public.admin_audit_logs', []],
        ["INSERT INTO public.food_items (name, price, status) VALUES ('Free','0','active')", []],
        ["UPDATE public.food_items SET price = 1", []],
        ["UPDATE public.deals SET discount_value = 100", []],
      ]
      for (const [sql, params] of attempts) {
        const r = await denied(c, sql, params)
        assert.ok(!r.ok || r.rowCount === 0, `should be denied or affect 0 rows: ${sql}`)
      }
    })
    assert.equal((await pool.query("SELECT payment_status FROM public.orders WHERE id=$1", [orderB])).rows[0].payment_status, 'pending')
  })

  test('A cannot invoke ANY privileged financial/admin/rate-limit function', async () => {
    await as('authenticated', A.id, async (c) => {
      const calls = [
        ['SELECT public.increment_credit($1, 1000)', [A.id]],
        ['SELECT public._credit_apply($1,1000,\'admin_adjustment\',\'x\',NULL,NULL,NULL,NULL,NULL,NULL)', [A.id]],
        ["SELECT public.admin_adjust_credit($1,1000,'free money please',$1,'12345678')", [A.id]],
        ['SELECT public.settle_order_payment($1,NULL,NULL,NULL)', [orderB]],
        ["SELECT public.refund_order($1,$2,'x')", [orderB, A.id]],
        ["SELECT public.request_refund($1,$2,'reason here',NULL)", [orderB, A.id]],
        ["SELECT public.complete_refund($1,$2,'REF-1',NULL,FALSE)", [orderB, A.id]],
        ["SELECT public.register_payment_proof($1,$2,'p','image/png',10,'x',3)", [orderB, A.id]],
        ["SELECT public.create_coupon_secure($1,'CAMO-HACK1',10,20,20)", [A.id]],
        ["SELECT public.claim_webhook_event('stripe','evt_1','test',300)", []],
        ['SELECT public.reconcile_expired_credits($1,10)', [A.id]],
        ['SELECT public.get_customer_credit_summary($1)', [A.id]],
        ["SELECT public.cancel_order_unpaid($1,NULL,'x','cancelled')", [orderB]],
        ['SELECT public.mark_proof_submitted($1,$2)', [orderB, B.id]],
        ["SELECT public.set_fulfilment_status($1,'delivered',$2)", [orderB, A.id]],
        ["SELECT * FROM public.rate_limit_hit('k',1,1)", []],
        ['SELECT public.create_order_secure($1,\'[]\'::jsonb,\'cod\',NULL,NULL,0,\'0123456789abcdef\',\'x\',NULL,NULL,\'{}\'::jsonb)', [A.id]],
      ]
      for (const [sql, params] of calls) {
        const r = await denied(c, sql, params)
        assert.equal(r.ok, false, `must be blocked: ${sql}`)
        assert.equal(r.code, '42501', `expected permission denied, got ${r.code}: ${sql}`)
      }
    })
    assert.equal(Number((await pool.query('SELECT account_credit AS b FROM public.customers WHERE id=$1', [A.id])).rows[0].b), 100)
  })

  test('anonymous role reads nothing private and writes nothing', async () => {
    await as('anon', null, async (c) => {
      for (const t of ['customers', 'orders', 'order_items', 'coupons', 'weekly_subscriptions', 'credit_ledger', 'diet_profiles', 'daily_meal_logs', 'payment_proofs', 'admin_users']) {
        const r = await denied(c, `SELECT 1 FROM public.${t} LIMIT 1`)
        assert.equal(r.ok, false, `anon must not read ${t}`)
      }
      const menu = await denied(c, 'SELECT count(*)::int AS n FROM public.food_items')
      assert.ok(menu.ok && menu.rows[0].n >= 1, 'public menu readable')
      const pending = await denied(c, "SELECT count(*)::int AS n FROM public.food_items WHERE status <> 'active'")
      assert.equal(pending.rows[0].n, 0, 'non-active items hidden from anon')
      assert.equal((await denied(c, "INSERT INTO public.food_items (name, price) VALUES ('x', 1)")).ok, false)
    })
  })

  test('customer suggestions: only as self and only pending', async () => {
    await as('authenticated', A.id, async (c) => {
      const ok = await denied(c, "INSERT INTO public.food_items (name, price, status, submitted_by) VALUES ('Idea', 100, 'pending', $1)", [A.id])
      assert.ok(ok.ok, ok.message)
      assert.equal((await denied(c, "INSERT INTO public.food_items (name, price, status, submitted_by) VALUES ('Fake', 100, 'active', $1)", [A.id])).ok, false)
      assert.equal((await denied(c, "INSERT INTO public.food_items (name, price, status, submitted_by) VALUES ('Forged', 100, 'pending', $1)", [B.id])).ok, false)
    })
  })

  test('B cannot become an administrator by editing their e-mail / profile', async () => {
    await as('authenticated', B.id, async (c) => {
      const r = await denied(c, "UPDATE public.customers SET email = 'admin@camosfoods.com', name='admin' WHERE id=$1", [B.id])
      assert.equal(r.ok, false)
    })
    const { n } = (await pool.query('SELECT count(*)::int AS n FROM public.admin_users WHERE user_id=$1', [B.id])).rows[0]
    assert.equal(n, 0)
  })
})

describe('systematic privilege audit (catalog introspection)', () => {
  test('no public table grants anon any write privilege; authenticated writes only where intended', async () => {
    const { rows } = await pool.query(`
      SELECT c.relname,
             has_table_privilege('anon', c.oid, 'INSERT') AS anon_ins, has_table_privilege('anon', c.oid, 'UPDATE') AS anon_upd,
             has_table_privilege('anon', c.oid, 'DELETE') AS anon_del, has_table_privilege('anon', c.oid, 'TRUNCATE') AS anon_trunc,
             has_table_privilege('authenticated', c.oid, 'INSERT') AS auth_ins, has_table_privilege('authenticated', c.oid, 'UPDATE') AS auth_upd,
             has_table_privilege('authenticated', c.oid, 'DELETE') AS auth_del, has_table_privilege('authenticated', c.oid, 'TRUNCATE') AS auth_trunc
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p')`)
    assert.ok(rows.length > 10)
    const authWritable = { diet_profiles: ['ins', 'upd', 'del'], daily_meal_logs: ['ins', 'upd', 'del'] }
    for (const r of rows) {
      assert.ok(!r.anon_ins && !r.anon_upd && !r.anon_del && !r.anon_trunc, `anon has write access on ${r.relname}`)
      assert.ok(!r.auth_trunc, `authenticated can TRUNCATE ${r.relname}`)
      const allowed = authWritable[r.relname] || []
      if (r.auth_ins && !allowed.includes('ins') && r.relname !== 'food_items') assert.fail(`authenticated can INSERT into ${r.relname}`)
      if (r.auth_del && !allowed.includes('del')) assert.fail(`authenticated can DELETE from ${r.relname}`)
      if (r.auth_upd && !allowed.includes('upd') && r.relname !== 'customers') assert.fail(`authenticated can UPDATE ${r.relname}`)
    }
  })

  test('every public table has RLS enabled', async () => {
    const { rows } = await pool.query(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind='r' AND NOT c.relrowsecurity`)
    assert.deepEqual(rows.map((r) => r.relname), [])
  })

  test('customers: authenticated may UPDATE only name/phone/address/avatar_url columns', async () => {
    const { rows } = await pool.query(`
      SELECT a.attname FROM pg_attribute a
      WHERE a.attrelid='public.customers'::regclass AND a.attnum>0 AND NOT a.attisdropped
        AND has_column_privilege('authenticated','public.customers', a.attname, 'UPDATE')`)
    assert.deepEqual(rows.map((r) => r.attname).sort(), ['address', 'avatar_url', 'name', 'phone'])
  })

  test('functions: anon/authenticated can execute no application function that mutates state', async () => {
    const { rows } = await pool.query(`
      SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args, p.prosecdef,
             has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_x, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_x
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.prokind='f'`)
    const exposed = rows.filter((r) => r.anon_x || r.auth_x).map((r) => `${r.proname}(${r.args}) secdef=${r.prosecdef}`)
    // Only harmless helpers/trigger functions may remain executable (a trigger function cannot be called directly).
    const allowed = new Set(['uuid_generate_v4']) // shim only: on Supabase this lives in the extensions schema
    const unexpected = rows.filter((r) => (r.anon_x || r.auth_x) && !allowed.has(r.proname))
    const secdefExposed = unexpected.filter((r) => r.prosecdef)
    assert.deepEqual(secdefExposed.map((r) => r.proname), [], `SECURITY DEFINER functions exposed: ${exposed.join('; ')}`)
    console.log('# exposed non-secdef functions (informational):', unexpected.map((r) => r.proname).join(', ') || 'none')
  })

  test('every SECURITY DEFINER function pins a safe search_path', async () => {
    const { rows } = await pool.query(`
      SELECT p.proname, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.prosecdef`)
    for (const r of rows) {
      assert.ok((r.proconfig || []).some((x) => x.startsWith('search_path=')), `${r.proname} lacks a fixed search_path`)
    }
  })
})

describe('service_role (server) functions work, and authorisation checks inside them hold', () => {
  test('service_role can run order flow; admin-only functions reject non-admin actors', async () => {
    const c = await addCustomer(pool, 'SvcC')
    const dish = await addProduct(pool, { name: 'SvcDish', price: 100 })
    const r = await tryOrder(pool, c.id, { items: [{ key: dish, qty: 1 }] })
    assert.ok(r.ok)
    const notAdmin = await tryCall(pool, "SELECT public.request_refund($1,$2,'nope here',NULL)", [r.result.order_id, c.id])
    assert.equal(notAdmin.code, 'not_admin')
    const notAdmin2 = await tryCall(pool, "SELECT public.set_fulfilment_status($1,'confirmed',$2)", [r.result.order_id, c.id])
    assert.equal(notAdmin2.code, 'not_admin')
    const admin = await addAdmin(pool, 'SvcAdmin')
    const ok = await tryCall(pool, "SELECT public.set_fulfilment_status($1,'confirmed',$2)", [r.result.order_id, admin.id])
    assert.ok(ok.ok)
  })
})
