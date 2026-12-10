// Migration tests on a real PostgreSQL server: 001-003 (legacy) -> seed representative legacy data ->
// apply 004-007 -> verify nothing was lost, nothing unsafe remains, and 006 is idempotent and never
// overwrites admin edits. Also writes security/CATALOG_COMPARISON.md.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import ts from 'typescript'
import { startCluster, applyBase, applyHardening, mig, addProduct, randomUUID, tryOrder } from './pgenv.mjs'

let cluster, pool
const snap = {}

before(async () => {
  cluster = await startCluster()
  pool = await cluster.newDatabase('legacy')
  await applyBase(pool)
})
after(async () => {
  try { await Promise.race([pool?.end(), new Promise((r) => setTimeout(r, 3000))]) } catch { /* ignore */ } // never hang if a failed test left a transaction open
  await cluster?.stop()
})

const one = async (sql, p) => (await pool.query(sql, p)).rows[0]
const all = async (sql, p) => (await pool.query(sql, p)).rows

function loadInCodeCatalog() {
  const require = createRequire(import.meta.url)
  const source = readFileSync(new URL('../../src/lib/menuData.ts', import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', js)(mod.exports, require, mod)
  return [...mod.exports.REAL_MENU_ITEMS, ...mod.exports.WINTER_PLAN_DISHES]
}

describe('legacy data survives migrations 004-007', () => {
  test('seed representative legacy production-like data', async () => {
    const mk = async (name, credit) => {
      const id = randomUUID()
      await pool.query('INSERT INTO auth.users (id,email) VALUES ($1,$2)', [id, `${name}@example.com`])
      await pool.query('INSERT INTO public.customers (id,name,email,account_credit) VALUES ($1,$2,$3,$4)', [id, name, `${name}@example.com`, credit])
      return id
    }
    snap.alice = await mk('alice', 200) // the old signup bonus
    snap.bob = await mk('bob', 0)
    snap.carol = await mk('carol', 1234.5)

    // Admin-edited catalog: price changed, a custom dish added, one dish deactivated.
    await pool.query("INSERT INTO public.food_items (name, price, calories, category, status) VALUES ('Chicken Pulao', 777, 620, 'rice', 'active')")
    snap.customDish = (await one("INSERT INTO public.food_items (name, price, calories, category, status) VALUES ('Custom Admin Special', 999, 400, 'main', 'active') RETURNING id")).id
    await pool.query("INSERT INTO public.food_items (name, price, calories, category, status) VALUES ('Retired Dish', 123, 100, 'main', 'inactive')")
    snap.foodBefore = await all('SELECT id, name, price, status FROM public.food_items ORDER BY id')

    const coupon = await one("INSERT INTO public.coupons (code, owner_id) VALUES ('CAMO-OLD1', $1) RETURNING id", [snap.alice])
    snap.coupon = coupon.id
    const o1 = await one("INSERT INTO public.orders (customer_id, subtotal, total, status, delivery_address) VALUES ($1, 1000, 1000, 'paid', 'addr') RETURNING id", [snap.bob])
    const o2 = await one("INSERT INTO public.orders (customer_id, subtotal, total, status) VALUES ($1, 500, 450, 'delivered') RETURNING id", [snap.carol])
    const o3 = await one("INSERT INTO public.orders (customer_id, subtotal, total, status) VALUES ($1, 300, 300, 'pending') RETURNING id", [snap.bob])
    snap.orders = [o1.id, o2.id, o3.id]
    await pool.query("INSERT INTO public.order_items (order_id, food_item_id, quantity, price_at_order, name_at_order) VALUES ($1,$2,2,500,'Custom Admin Special')", [o1.id, snap.customDish])
    snap.sub1 = (await one("INSERT INTO public.weekly_subscriptions (user_name, phone, email, package_plan) VALUES ('Bob', '0300', 'bob@example.com', 'Diet 5') RETURNING id")).id
    snap.sub2 = (await one("INSERT INTO public.weekly_subscriptions (user_name, phone, email, package_plan) VALUES ('Stranger', '0311', 'nobody@example.com', 'Desi 7') RETURNING id")).id
    snap.sub3 = (await one("INSERT INTO public.weekly_subscriptions (user_name, phone, package_plan) VALUES ('NoEmail', '0322', 'Winter') RETURNING id")).id
    snap.balances = Object.fromEntries((await all('SELECT id, account_credit FROM public.customers')).map((r) => [r.id, Number(r.account_credit)]))
    snap.ordersBefore = await all('SELECT id, customer_id, subtotal, total, status FROM public.orders ORDER BY id')
  })

  test('apply 004, 005, 006, 007 in order without error', async () => {
    await applyHardening(pool)
  })

  test('customer ids, balances and the old balances are preserved; ledger opening balances match exactly', async () => {
    const now = Object.fromEntries((await all('SELECT id, account_credit FROM public.customers')).map((r) => [r.id, Number(r.account_credit)]))
    assert.deepEqual(now, snap.balances)
    for (const [id, bal] of Object.entries(snap.balances)) {
      const s = Number((await one('SELECT COALESCE(SUM(amount),0) AS s FROM public.credit_ledger WHERE customer_id=$1', [id])).s)
      assert.equal(s, bal, 'opening balance entry must equal the preserved balance')
      const lotSum = Number((await one("SELECT COALESCE(SUM(remaining_amount),0) AS s FROM public.credit_lots WHERE customer_id=$1 AND status='active'", [id])).s)
      assert.equal(lotSum, bal, 'opening 90-day credit lot must equal the preserved balance')
    }
    assert.equal((await one("SELECT count(*)::int AS n FROM public.credit_ledger WHERE type='opening_balance'")).n, 2, 'zero balances get no invented entry')
    assert.equal((await one("SELECT count(*)::int AS n FROM public.credit_lots WHERE source='opening_balance'")).n, 2, 're-running migration never duplicates opening lots')
  })

  test('orders keep ids, owners and amounts; paid/confirmed history is flagged for review, never auto-trusted', async () => {
    const now = await all('SELECT id, customer_id, subtotal, total, status FROM public.orders ORDER BY id')
    assert.deepEqual(now.map((r) => ({ ...r, status: undefined })), snap.ordersBefore.map((r) => ({ ...r, status: undefined })))
    const o = await all('SELECT id, payment_status, fulfilment_status, payment_needs_review FROM public.orders ORDER BY id')
    const byId = Object.fromEntries(o.map((r) => [r.id, r]))
    assert.equal(byId[snap.orders[0]].payment_status, 'pending', "a legacy 'paid' is NOT assumed to be verified")
    assert.equal(byId[snap.orders[0]].payment_needs_review, true)
    assert.equal(byId[snap.orders[1]].payment_needs_review, true)
    assert.equal(byId[snap.orders[2]].payment_needs_review, false)
    assert.equal(byId[snap.orders[1]].fulfilment_status, 'delivered')
    assert.equal((await one('SELECT count(*)::int AS n FROM public.order_items')).n, 1)
  })

  test('coupon ownership and subscription records preserved; backfill is exact-match only', async () => {
    assert.equal((await one('SELECT owner_id FROM public.coupons WHERE id=$1', [snap.coupon])).owner_id, snap.alice)
    const subs = Object.fromEntries((await all('SELECT id, customer_id, status FROM public.weekly_subscriptions')).map((r) => [r.id, r]))
    assert.equal(Object.keys(subs).length, 3, 'no subscription lost')
    assert.equal(subs[snap.sub1].customer_id, snap.bob, 'unique e-mail match is attached')
    assert.equal(subs[snap.sub2].customer_id, null, 'unmatched stays NULL for admin review')
    assert.equal(subs[snap.sub3].customer_id, null)
    assert.equal(subs[snap.sub1].status, 'active', 'legacy active subscriptions stay active')
    const review = await all('SELECT id FROM public.weekly_subscriptions_needing_review')
    assert.equal(review.length, 2)
  })

  test('admin catalog edits preserved: price 777 kept, custom dish kept, inactive stays inactive, no duplicate names', async () => {
    const pulao = await one("SELECT price, legacy_slug FROM public.food_items WHERE lower(name)='chicken pulao'")
    assert.equal(Number(pulao.price), 777, 'seed must never overwrite an admin price edit')
    assert.equal(pulao.legacy_slug, 'camos-chicken-pulao', 'but the existing row gains the stable slug')
    assert.equal(Number((await one('SELECT price FROM public.food_items WHERE id=$1', [snap.customDish])).price), 999)
    assert.equal((await one("SELECT status FROM public.food_items WHERE name='Retired Dish'")).status, 'inactive')
    const dup = await all('SELECT lower(name) AS n, count(*)::int AS c FROM public.food_items GROUP BY lower(name) HAVING count(*) > 1')
    assert.deepEqual(dup, [])
    for (const b of snap.foodBefore) {
      const a = await one('SELECT price, status FROM public.food_items WHERE id=$1', [b.id])
      assert.ok(a, `food item ${b.name} still exists`)
      assert.equal(Number(a.price), Number(b.price), `price of ${b.name} unchanged by migrations`)
      assert.equal(a.status, b.status)
    }
  })

  test('006 is idempotent: re-applying changes nothing', async () => {
    const before = await all('SELECT id, name, price, status, legacy_slug FROM public.food_items ORDER BY id')
    await pool.query(mig('006_catalog_seed.sql'))
    await pool.query(mig('006_catalog_seed.sql'))
    const after = await all('SELECT id, name, price, status, legacy_slug FROM public.food_items ORDER BY id')
    assert.deepEqual(after, before)
  })

  test('migrations 004-007 can be applied a second time (re-runnable)', async () => {
    await applyHardening(pool)
    assert.equal((await one("SELECT count(*)::int AS n FROM public.credit_ledger WHERE type='opening_balance'")).n, 2)
  })

  test('catalog comparison: every in-code dish/plan is present, price differences are reported (DB wins)', async () => {
    const code = loadInCodeCatalog()
    const rows = await all('SELECT legacy_slug, name, price, status, category FROM public.food_items')
    const bySlug = Object.fromEntries(rows.filter((r) => r.legacy_slug).map((r) => [r.legacy_slug, r]))
    const lines = []
    let missing = 0
    for (const d of code) {
      const db = bySlug[d.id]
      if (!db) { missing++; lines.push(`| ${d.name} | ${d.price} | MISSING | |`); continue }
      const note = Number(db.price) === Number(d.price) ? 'same' : 'DIFFERENT (database value is authoritative)'
      lines.push(`| ${d.name} | ${d.price} | ${Number(db.price)} | ${note} |`)
    }
    const plans = { 'plan-winter_7': 4400, 'plan-diet_5': 3550, 'plan-diet_7': 5250, 'plan-desi_5': 2800, 'plan-desi_7_chicken': 3750, 'plan-desi_7_beef': 3900 }
    for (const [slug, price] of Object.entries(plans)) {
      const db = bySlug[slug]
      if (!db) { missing++; lines.push(`| ${slug} | ${price} | MISSING | |`); continue }
      assert.equal(Number(db.price), price, `plan ${slug} price must equal the approved package price`)
      lines.push(`| ${db.name} (plan) | ${price} | ${Number(db.price)} | same |`)
    }
    assert.equal(missing, 0, 'every in-code catalog entry must exist in the database after 006')
    const report = [
      '# Catalog comparison (generated by tests/pg/migration.test.mjs)',
      '',
      'Scenario: a test database built from migrations 001-003, with one admin price edit (Chicken Pulao 777), one admin-created dish and one deactivated dish, then migrations 004-007 applied.',
      'This is a LOCAL test database, not the live catalog. Run `scripts/catalog-preflight.sql` against production (read-only) for the real comparison before applying 006.',
      '',
      '| Item | In-code price (PKR) | Database price after 006 | Result |',
      '|---|---|---|---|',
      ...lines,
      '',
      `In-code entries checked: ${code.length} dishes + ${Object.keys(plans).length} plans. Missing after migration: ${missing}.`,
    ].join('\n')
    writeFileSync(new URL('../../security/CATALOG_COMPARISON.md', import.meta.url), report + '\n')
  })

  test('no unsafe privilege/policy remains after the legacy migration path', async () => {
    const cols = await all(`SELECT a.attname FROM pg_attribute a WHERE a.attrelid='public.customers'::regclass AND a.attnum>0 AND NOT a.attisdropped AND has_column_privilege('authenticated','public.customers',a.attname,'UPDATE')`)
    assert.deepEqual(cols.map((c) => c.attname).sort(), ['address', 'avatar_url', 'name', 'phone'])
    const wide = await all(`SELECT polname, polrelid::regclass::text AS tbl, polcmd FROM pg_policy WHERE pg_get_expr(polqual, polrelid) = 'true' OR pg_get_expr(polwithcheck, polrelid) = 'true'`)
    assert.deepEqual(wide, [], 'no USING(true)/WITH CHECK(true) policy may remain')
    const forAll = await all(`SELECT polname, polrelid::regclass::text AS tbl FROM pg_policy WHERE polcmd='*' AND polrelid::regclass::text IN ('public.customers','public.orders','public.order_items','public.coupons','public.weekly_subscriptions')`)
    assert.deepEqual(forAll, [], 'no FOR ALL policy on money tables')
    const inc = await one("SELECT has_function_privilege('authenticated','public.increment_credit(uuid,numeric)','EXECUTE') AS a, has_function_privilege('service_role','public.increment_credit(uuid,numeric)','EXECUTE') AS s, has_function_privilege('anon','public.increment_credit(uuid,numeric)','EXECUTE') AS n")
    assert.deepEqual(inc, { a: false, s: false, n: false })
    const bucket = await one("SELECT public FROM storage.buckets WHERE id='payment-proofs'")
    assert.equal(bucket.public, false)
    const objPol = await all("SELECT policyname FROM pg_policies WHERE schemaname='storage' AND tablename='objects'")
    assert.deepEqual(objPol, [], 'no storage.objects policy: nothing reachable by anon/authenticated')
  })

  test('after migration the secure order path works on migrated legacy data (old plan id style resolves exactly)', async () => {
    const buyer = snap.carol
    const r = await tryOrder(pool, buyer, { items: [{ key: 'plan-winter_7', qty: 1 }] })
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(Number(r.result.subtotal), 4400)
    const bad = await tryOrder(pool, buyer, { items: [{ key: 'plan-winter', qty: 1 }] })
    assert.equal(bad.ok, false)
    assert.equal(bad.code, 'unknown_product')
  })
})

describe('catalog preflight report (read-only) matches what 006 then does', () => {
  test('preflight lists WILL GET SLUG / WILL BE INSERTED / price differences and 006 follows it exactly', async () => {
    const db = await cluster.newDatabase('preflight')
    try {
      await applyBase(db)
      await db.query("INSERT INTO public.food_items (name, price, calories, category, status) VALUES ('Chicken Pulao', 777, 620, 'rice', 'active'), ('Chicken Tacos', 650, 400, 'main', 'active'), ('Admin Only Dish', 321, 100, 'main', 'active')")
      await db.query(mig('004_security_foundation.sql'))
      await db.query(mig('005_financial_core.sql'))
      const before = (await db.query('SELECT count(*)::int AS n FROM public.food_items')).rows[0].n
      const sql = readFileSync(new URL('../../scripts/catalog-preflight.sql', import.meta.url), 'utf8')
      assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE)\b/i.test(sql.replace(/--.*$/gm, '').replace(/'[^']*'/g, "''")), 'preflight must be read-only')
      const results = await db.query(sql)
      const rows = results[0].rows
      const by = Object.fromEntries(rows.map((r) => [r.code_name, r]))
      assert.equal(by['Chicken Pulao'].action, 'WILL GET SLUG')
      assert.equal(by['Chicken Pulao'].note, 'PRICE DIFFERS (db wins)')
      assert.equal(Number(by['Chicken Pulao'].price_in_db), 777)
      assert.equal(by['Chicken Tacos'].action, 'WILL GET SLUG')
      const toInsert = rows.filter((r) => r.action === 'WILL BE INSERTED').length
      assert.ok(toInsert >= 20)
      assert.ok(results[1].rows.some((r) => r.name === 'Admin Only Dish'), 'admin-created dishes are listed as informational')
      assert.equal((await db.query('SELECT count(*)::int AS n FROM public.food_items')).rows[0].n, before, 'preflight changed nothing')
      await db.query(mig('006_catalog_seed.sql'))
      const after = (await db.query('SELECT count(*)::int AS n FROM public.food_items')).rows[0].n
      assert.equal(after - before, toInsert, '006 inserts exactly the rows the preflight announced')
      assert.equal(Number((await db.query("SELECT price FROM public.food_items WHERE lower(name)='chicken pulao'")).rows[0].price), 777)
    } finally {
      await db.end()
    }
  })
})