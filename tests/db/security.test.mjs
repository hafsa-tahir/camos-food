import { test, before, describe } from 'node:test'
import assert from 'node:assert/strict'
import { createDb, addCustomer, addAdmin, addProduct, as, createOrder, CONFIG, uuid } from './harness.mjs'

let db
before(async () => {
  db = await createDb()
})

const one = async (sql, params) => (await db.query(sql, params)).rows[0]
const balance = async (id) => Number((await one('SELECT account_credit FROM public.customers WHERE id=$1', [id])).account_credit)
const newCoupon = async (ownerId, code, { maxUses = 1 } = {}) =>
  (await one('INSERT INTO public.coupons (code, owner_id, max_uses) VALUES ($1,$2,$3) RETURNING id', [code, ownerId, maxUses])).id

describe('A. Direct database access as ordinary roles (RLS + privileges)', () => {
  test('increment_credit() cannot be executed by anon, authenticated, or even service_role', async () => {
    const victim = await addCustomer(db, 'Victim')
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await assert.rejects(
        as(db, role, victim.id, () => db.query('SELECT public.increment_credit($1, 999999)', [victim.id])),
        /permission denied|disabled/i,
        `role ${role} must not run increment_credit`
      )
    }
    assert.equal(await balance(victim.id), 0)
  })

  test('customer cannot raise their own account_credit, but may edit allowed profile fields', async () => {
    const a = await addCustomer(db, 'Alice')
    await assert.rejects(
      as(db, 'authenticated', a.id, () => db.query('UPDATE public.customers SET account_credit = 99999 WHERE id = $1', [a.id])),
      /permission denied/i
    )
    await assert.rejects(
      as(db, 'authenticated', a.id, () => db.query("UPDATE public.customers SET email = 'x@y.z' WHERE id = $1", [a.id])),
      /permission denied/i
    )
    await as(db, 'authenticated', a.id, () => db.query("UPDATE public.customers SET name = 'Alice Q', phone = '0300' WHERE id = $1", [a.id]))
    assert.equal(await balance(a.id), 0)
    assert.equal((await one('SELECT name FROM public.customers WHERE id=$1', [a.id])).name, 'Alice Q')
  })

  test('customer A cannot read or modify customer B data (profile, orders, coupons, subscriptions)', async () => {
    const a = await addCustomer(db, 'Anna')
    const b = await addCustomer(db, 'Ben')
    const prod = await addProduct(db, { name: 'IsoDish', price: 100, slug: 'iso-dish' })
    const ob = await createOrder(db, b.id, { items: [{ key: prod, qty: 1 }] })
    await newCoupon(b.id, 'BENCODE1')
    await db.query("INSERT INTO public.weekly_subscriptions (user_name, phone, package_plan, customer_id) VALUES ('Ben','1','Plan',$1)", [b.id])

    await as(db, 'authenticated', a.id, async () => {
      assert.equal((await db.query('SELECT id FROM public.customers WHERE id=$1', [b.id])).rows.length, 0)
      assert.equal((await db.query('SELECT id FROM public.orders WHERE id=$1', [ob.order_id])).rows.length, 0)
      assert.equal((await db.query('SELECT id FROM public.order_items WHERE order_id=$1', [ob.order_id])).rows.length, 0)
      assert.equal((await db.query("SELECT id FROM public.coupons WHERE code='BENCODE1'")).rows.length, 0)
      assert.equal((await db.query('SELECT id FROM public.weekly_subscriptions WHERE customer_id=$1', [b.id])).rows.length, 0)
      assert.equal((await db.query('SELECT id FROM public.credit_ledger WHERE customer_id=$1', [b.id])).rows.length, 0)
    })
    // Ben sees his own.
    await as(db, 'authenticated', b.id, async () => {
      assert.equal((await db.query('SELECT id FROM public.orders')).rows.length >= 1, true)
      assert.equal((await db.query('SELECT id FROM public.weekly_subscriptions')).rows.length, 1)
    })
  })

  test('customers cannot write orders / items / coupons / subscriptions / ledger directly', async () => {
    const a = await addCustomer(db, 'Writer')
    const attempts = [
      ["INSERT INTO public.orders (customer_id, subtotal, total) VALUES ($1, 1, 0)", [a.id]],
      ["UPDATE public.orders SET total = 0, payment_status = 'verified'", []],
      ["DELETE FROM public.orders", []],
      ["INSERT INTO public.coupons (code, owner_id, friend_discount_percent, owner_reward_amount) VALUES ('EVIL1', $1, 100, 99999)", [a.id]],
      ["UPDATE public.coupons SET is_active = true", []],
      ["INSERT INTO public.weekly_subscriptions (user_name, phone, package_plan, customer_id) VALUES ('x','1','p',$1)", [a.id]],
      ["INSERT INTO public.credit_ledger (customer_id, type, amount, reason) VALUES ($1,'admin_adjustment',9999,'x')", [a.id]],
      ["INSERT INTO public.admin_users (user_id, role) VALUES ($1,'owner')", [a.id]],
      ["SELECT * FROM public.admin_users", []],
      ["SELECT * FROM public.admin_audit_logs", []],
      ["SELECT * FROM public.rate_limit_counters", []],
      ["SELECT * FROM public.payment_proofs", []],
      ["SELECT * FROM public.coupon_redemptions", []],
    ]
    for (const [sql, params] of attempts) {
      await assert.rejects(as(db, 'authenticated', a.id, () => db.query(sql, params)), /permission denied|row-level security/i, sql)
    }
  })

  test('anon cannot read private tables (subscriptions, customers, orders)', async () => {
    for (const t of ['weekly_subscriptions', 'customers', 'orders', 'coupons', 'credit_ledger']) {
      await assert.rejects(as(db, 'anon', null, () => db.query(`SELECT * FROM public.${t}`)), /permission denied/i, t)
    }
  })

  test('privileged order/payment/credit functions are not callable by anon or authenticated', async () => {
    const a = await addCustomer(db, 'Caller')
    const calls = [
      ['SELECT public.create_order_secure($1,$2::jsonb,\'cod\',NULL,NULL,0,$3,\'a\',\'\',NULL,$4::jsonb)', [a.id, '[]', 'k'.repeat(20), JSON.stringify(CONFIG)]],
      ['SELECT public.settle_order_payment($1,$1,NULL,NULL)', [a.id]],
      ['SELECT public.refund_order($1,$1,\'x\')', [a.id]],
      ['SELECT public.admin_adjust_credit($1,100,\'free money\',$1,\'12345678\')', [a.id]],
      ['SELECT public.cancel_order_unpaid($1,$1,\'x\',\'cancelled\')', [a.id]],
      ['SELECT public._credit_apply($1,100,\'admin_adjustment\',\'x\',NULL,NULL,NULL,NULL,NULL,NULL)', [a.id]],
      ["SELECT * FROM public.rate_limit_hit('k',1,1)", []],
    ]
    for (const role of ['anon', 'authenticated']) {
      for (const [sql, params] of calls) {
        await assert.rejects(as(db, role, a.id, () => db.query(sql, params)), /permission denied/i, `${role}: ${sql.slice(0, 60)}`)
      }
    }
  })

  test('customer may suggest a pending dish only as themselves; cannot publish active items', async () => {
    const a = await addCustomer(db, 'Suggester')
    const b = await addCustomer(db, 'Other')
    await as(db, 'authenticated', a.id, () =>
      db.query("INSERT INTO public.food_items (name, price, status, submitted_by) VALUES ('Idea', 100, 'pending', $1)", [a.id]))
    await assert.rejects(
      as(db, 'authenticated', a.id, () => db.query("INSERT INTO public.food_items (name, price, status, submitted_by) VALUES ('Fake', 1, 'active', $1)", [a.id])),
      /row-level security/i)
    await assert.rejects(
      as(db, 'authenticated', a.id, () => db.query("INSERT INTO public.food_items (name, price, status, submitted_by) VALUES ('Forged', 1, 'pending', $1)", [b.id])),
      /row-level security/i)
    await assert.rejects(
      as(db, 'authenticated', a.id, () => db.query("UPDATE public.food_items SET price = 1")), /permission denied/i)
  })
})

describe('B. Admin identity and audit trail', () => {
  test('audit log is append-only and role grants are audited automatically', async () => {
    const boss = await addAdmin(db, 'Auditor')
    const { rows } = await db.query("SELECT * FROM public.admin_audit_logs WHERE resource_type='admin_users' AND resource_id=$1", [boss.id])
    assert.equal(rows.length >= 1, true)
    await assert.rejects(db.query('UPDATE public.admin_audit_logs SET action = $1', ['tampered']), /append-only/)
    await assert.rejects(db.query('DELETE FROM public.admin_audit_logs'), /append-only/)
  })
})

describe('C. Server-side pricing and cart validation', () => {
  let a, p1, p2
  before(async () => {
    a = await addCustomer(db, 'Shopper')
    p1 = await addProduct(db, { name: 'Dish One', price: 500, slug: 'dish-one' })
    p2 = await addProduct(db, { name: 'Dish Two', price: 300, slug: 'dish-two' })
  })

  test('subtotal is computed from database prices (uuid or exact legacy slug)', async () => {
    const r = await createOrder(db, a.id, { items: [{ key: p1, qty: 2 }, { key: 'dish-two', qty: 1 }] })
    assert.equal(Number(r.subtotal), 1300)
    assert.equal(Number(r.total), 1300)
    const items = (await db.query('SELECT name_at_order, price_at_order, quantity FROM public.order_items WHERE order_id=$1 ORDER BY price_at_order DESC', [r.order_id])).rows
    assert.deepEqual(items.map((i) => [i.name_at_order, Number(i.price_at_order), i.quantity]), [['Dish One', 500, 2], ['Dish Two', 300, 1]])
  })

  test('rejects empty cart, unknown product, fuzzy name, zero/negative/huge/non-integer quantity, duplicates, inactive product', async () => {
    const inactive = await addProduct(db, { name: 'Gone', price: 10, slug: 'gone', status: 'inactive' })
    const bad = [
      [[], /ERR:empty_cart/],
      [[{ key: uuid(), qty: 1 }], /ERR:unknown_product/],
      [[{ key: 'dish', qty: 1 }], /ERR:unknown_product/], // partial match must NOT resolve
      [[{ key: 'Dish One', qty: 1 }], /ERR:unknown_product/], // name match must NOT resolve
      [[{ key: p1, qty: 0 }], /ERR:invalid_quantity/],
      [[{ key: p1, qty: -3 }], /ERR:invalid_quantity/],
      [[{ key: p1, qty: 21 }], /ERR:invalid_quantity/],
      [[{ key: p1, qty: 1.5 }], /ERR:invalid_quantity/],
      [[{ key: p1, qty: 'abc' }], /ERR:invalid_quantity/],
      [[{ key: p1, qty: 1 }, { key: 'dish-one', qty: 1 }], /ERR:duplicate_line/],
      [[{ key: inactive, qty: 1 }], /ERR:product_unavailable/],
    ]
    for (const [items, re] of bad) {
      await assert.rejects(createOrder(db, a.id, { items }), re, JSON.stringify(items))
    }
  })

  test('client-supplied prices are ignored (only key + qty are read)', async () => {
    const r = await createOrder(db, a.id, { items: [{ key: p1, qty: 1, price: 1, total: 0 }] })
    assert.equal(Number(r.total), 500)
  })

  test('idempotency: the same checkout key never creates a second order or spends credit twice', async () => {
    const rich = await addCustomer(db, 'Rich', { credit: 400 })
    const key = 'idem-' + uuid()
    const first = await createOrder(db, rich.id, { items: [{ key: p1, qty: 1 }], credit: 400, key })
    const second = await createOrder(db, rich.id, { items: [{ key: p1, qty: 1 }], credit: 400, key })
    assert.equal(first.order_id, second.order_id)
    assert.equal(second.replayed, true)
    assert.equal((await one('SELECT count(*)::int n FROM public.orders WHERE customer_id=$1', [rich.id])).n, 1)
    assert.equal(await balance(rich.id), 0)
    assert.equal((await one("SELECT count(*)::int n FROM public.credit_ledger WHERE customer_id=$1 AND type='credit_spent'", [rich.id])).n, 1)
  })
})

describe('D. Reward credit ledger', () => {
  test('credit is capped at the balance and at the amount owed; balance never goes negative', async () => {
    const p = await addProduct(db, { name: 'CreditDish', price: 1300, slug: 'credit-dish' })
    const c = await addCustomer(db, 'Spender', { credit: 1000 })
    const r = await createOrder(db, c.id, { items: [{ key: p, qty: 1 }], credit: 5000 })
    assert.equal(Number(r.credit_applied), 1000)
    assert.equal(Number(r.total), 300)
    assert.equal(await balance(c.id), 0)
    const none = await addCustomer(db, 'Broke')
    const r2 = await createOrder(db, none.id, { items: [{ key: p, qty: 1 }], credit: 500 })
    assert.equal(Number(r2.credit_applied), 0)
    await assert.rejects(createOrder(db, none.id, { items: [{ key: p, qty: 1 }], credit: -5 }), /ERR:invalid_credit/)
  })

  test('order fully covered by credit settles without minting a referral reward', async () => {
    const p = await addProduct(db, { name: 'SmallDish', price: 200, slug: 'small-dish' })
    const owner = await addCustomer(db, 'RefOwner')
    const friend = await addCustomer(db, 'RefFriend', { credit: 500 })
    await newCoupon(owner.id, 'FULLCRD1')
    const r = await createOrder(db, friend.id, { items: [{ key: p, qty: 1 }], credit: 500, coupon: 'FULLCRD1' })
    assert.equal(Number(r.total), 0)
    assert.equal(r.payment_status, 'verified')
    assert.equal(await balance(owner.id), 0)
  })

  test('ledger and balance never diverge', async () => {
    const { rows } = await db.query(`
      SELECT c.id FROM public.customers c
      WHERE c.account_credit <> COALESCE((SELECT sum(amount) FROM public.credit_ledger l WHERE l.customer_id = c.id), 0)`)
    assert.deepEqual(rows, [])
  })

  test('admin credit adjustment requires an active administrator, a reason and a key', async () => {
    const boss = await addAdmin(db, 'Adjuster')
    const cust = await addCustomer(db, 'Adjusted')
    await assert.rejects(db.query("SELECT public.admin_adjust_credit($1, 50, 'goodwill gesture', $2, 'adjust-key-1')", [cust.id, cust.id]), /ERR:not_admin/)
    await assert.rejects(db.query("SELECT public.admin_adjust_credit($1, 50, 'x', $2, 'adjust-key-1')", [cust.id, boss.id]), /ERR:reason_required/)
    await db.query("SELECT public.admin_adjust_credit($1, 50, 'goodwill gesture', $2, 'adjust-key-1')", [cust.id, boss.id])
    await db.query("SELECT public.admin_adjust_credit($1, 50, 'goodwill gesture', $2, 'adjust-key-1')", [cust.id, boss.id]) // replay
    assert.equal(await balance(cust.id), 50)
    await assert.rejects(db.query("SELECT public.admin_adjust_credit($1, -500, 'clawback test', $2, 'adjust-key-2')", [cust.id, boss.id]), /ERR:insufficient_credit/)
    assert.equal(await balance(cust.id), 50)
  })
})

describe('E. Coupons, referral rewards and settlement', () => {
  let p
  before(async () => {
    p = await addProduct(db, { name: 'CouponDish', price: 1000, slug: 'coupon-dish' })
  })

  test('friend gets 10%; owner reward (20% of subtotal) is issued ONLY after verified payment, exactly once', async () => {
    const owner = await addCustomer(db, 'Owner1')
    const friend = await addCustomer(db, 'Friend1')
    await newCoupon(owner.id, 'REFER001')
    const r = await createOrder(db, friend.id, { items: [{ key: p, qty: 1 }], coupon: 'REFER001' })
    assert.equal(Number(r.discount), 100)
    assert.equal(Number(r.total), 900)
    assert.equal(await balance(owner.id), 0, 'no reward for an unpaid order')

    const s1 = await db.query('SELECT public.settle_order_payment($1,NULL,NULL,900) r', [r.order_id])
    assert.equal(Number(s1.rows[0].r.reward_issued), 200)
    const s2 = await db.query('SELECT public.settle_order_payment($1,NULL,NULL,900) r', [r.order_id])
    assert.equal(s2.rows[0].r.already_settled, true)
    assert.equal(await balance(owner.id), 200)
    assert.equal((await one("SELECT count(*)::int n FROM public.credit_ledger WHERE customer_id=$1 AND type='referral_reward'", [owner.id])).n, 1)
    const cp = await one("SELECT times_used, is_active FROM public.coupons WHERE code='REFER001'")
    assert.deepEqual([cp.times_used, cp.is_active], [1, false])
  })

  test('single-use coupon cannot be reserved twice, and a used coupon is rejected', async () => {
    const owner = await addCustomer(db, 'Owner2')
    const f1 = await addCustomer(db, 'F1')
    const f2 = await addCustomer(db, 'F2')
    await newCoupon(owner.id, 'ONCEONLY')
    await createOrder(db, f1.id, { items: [{ key: p, qty: 1 }], coupon: 'ONCEONLY' })
    await assert.rejects(createOrder(db, f2.id, { items: [{ key: p, qty: 1 }], coupon: 'ONCEONLY' }), /ERR:coupon_used/)
    await assert.rejects(createOrder(db, f2.id, { items: [{ key: p, qty: 1 }], coupon: 'NOSUCHCODE' }), /ERR:invalid_coupon/)
  })

  test('owner redeeming their own coupon is STRICTLY REJECTED and leaves coupon & balances untouched', async () => {
    const owner = await addCustomer(db, 'SelfOwner', { credit: 100 })
    await newCoupon(owner.id, 'SELF0001')
    await assert.rejects(
      createOrder(db, owner.id, { items: [{ key: p, qty: 1 }], coupon: 'SELF0001' }),
      /ERR:self_redemption_not_allowed/
    )
    const cp = await one("SELECT is_active, times_used FROM public.coupons WHERE code='SELF0001'")
    assert.deepEqual(cp, { is_active: true, times_used: 0 })
    assert.equal((await one("SELECT count(*)::int AS n FROM public.coupon_redemptions")).n >= 0, true)
    assert.equal((await one("SELECT count(*)::int AS n FROM public.coupon_redemptions r JOIN public.coupons c ON c.id=r.coupon_id WHERE c.code='SELF0001'")).n, 0)
    assert.equal(await balance(owner.id), 100, 'balance untouched')
  })

  test('stacking: promotional deal + 10% friend coupon + reward credit stack; owner still earns 20% of original subtotal', async () => {
    const owner = await addCustomer(db, 'StackOwner')
    const friend = await addCustomer(db, 'StackFriend', { credit: 200 })
    await newCoupon(owner.id, 'STACK001')
    const dealId = (await one("INSERT INTO public.deals (title, discount_type, discount_value, applies_to, min_order_amount) VALUES ('10% Storewide Deal', 'percentage', 10, 'storewide', 500) RETURNING id")).id
    // Subtotal 1000 - deal 100 - friend coupon 100 = 800 remaining; credit 200 -> payable 600
    const r = await createOrder(db, friend.id, { items: [{ key: p, qty: 1 }], deal: dealId, coupon: 'STACK001', credit: 200 })
    assert.equal(Number(r.subtotal), 1000)
    assert.equal(Number(r.credit_applied), 200)
    assert.equal(Number(r.total), 600)
    await db.query('SELECT public.settle_order_payment($1,NULL,NULL,NULL)', [r.order_id])
    // Owner earns 20% of ORIGINAL subtotal (1000) = 200
    assert.equal(await balance(owner.id), 200)
    const lot = await one('SELECT original_amount, remaining_amount, expires_at, issued_at FROM public.credit_lots WHERE customer_id=$1', [owner.id])
    assert.equal(Number(lot.original_amount), 200)
    assert.equal(Number(lot.remaining_amount), 200)
    const diffDays = (new Date(lot.expires_at).getTime() - new Date(lot.issued_at).getTime()) / (1000 * 60 * 60 * 24)
    assert.ok(Math.abs(diffDays - 90) < 0.01, `expected 90-day expiry, got ${diffDays}`)
  })

  test('individual 90-day expiration, FIFO earliest-expiry spending, and cancellation preserving original expiry', async () => {
    const admin = await addAdmin(db, 'ExpAdmin')
    const c = await addCustomer(db, 'ExpCustomer')
    // Issue Lot A (100, expires in 10 days) and Lot B (150, expires in 80 days) and Lot C (50, ALREADY expired)
    await db.query("SELECT public.admin_adjust_credit($1, 100, 'lot A soon', $2, 'lot-a-key-01')", [c.id, admin.id])
    await db.query("SELECT public.admin_adjust_credit($1, 150, 'lot B later', $2, 'lot-b-key-02')", [c.id, admin.id])
    await db.query("SELECT public.admin_adjust_credit($1, 50, 'lot C past', $2, 'lot-c-key-03')", [c.id, admin.id])
    const lots = (await db.query('SELECT id, original_amount FROM public.credit_lots WHERE customer_id=$1 ORDER BY created_at ASC', [c.id])).rows
    await db.query("UPDATE public.credit_lots SET expires_at = now() + interval '10 days' WHERE id=$1", [lots[0].id])
    await db.query("UPDATE public.credit_lots SET expires_at = now() + interval '80 days' WHERE id=$1", [lots[1].id])
    await db.query("UPDATE public.credit_lots SET expires_at = now() - interval '1 minute' WHERE id=$1", [lots[2].id])
    const origExpA = (await one('SELECT expires_at FROM public.credit_lots WHERE id=$1', [lots[0].id])).expires_at

    // Checkout asks for 300: Lot C (50, expired) is excluded immediately! Spends 120: 100 from Lot A (FIFO) + 20 from Lot B.
    const r = await createOrder(db, c.id, { items: [{ key: p, qty: 1 }], credit: 120 })
    assert.equal(Number(r.credit_applied), 120)
    assert.equal(await balance(c.id), 130, '250 valid - 120 spent = 130; 50 expired excluded')
    assert.equal(Number((await one('SELECT remaining_amount FROM public.credit_lots WHERE id=$1', [lots[0].id])).remaining_amount), 0, 'earliest lot A spent first')
    assert.equal(Number((await one('SELECT remaining_amount FROM public.credit_lots WHERE id=$1', [lots[1].id])).remaining_amount), 130, 'later lot B partially spent')
    assert.equal((await one('SELECT status FROM public.credit_lots WHERE id=$1', [lots[2].id])).status, 'expired')

    // Reconcile again -> idempotent (never double-expires)
    const rec2 = (await one('SELECT public.reconcile_expired_credits($1) AS r', [c.id])).r
    assert.equal(rec2.expired_lots, 0)
    assert.equal(await balance(c.id), 130)

    // Cancel order -> restores Lot A (100) and Lot B (20) with ORIGINAL expires_at preserved (never restarted)
    await db.query("SELECT public.cancel_order_unpaid($1, NULL, 'cancelled', 'cancelled')", [r.order_id])
    assert.equal(await balance(c.id), 250)
    const lotAAfter = await one('SELECT remaining_amount, expires_at FROM public.credit_lots WHERE id=$1', [lots[0].id])
    assert.equal(Number(lotAAfter.remaining_amount), 100)
    assert.equal(new Date(lotAAfter.expires_at).getTime(), new Date(origExpA).getTime(), 'original expiry preserved')

    // If Lot A expires WHILE an order holding it is pending, cancelling does NOT restore it as spendable
    const r2 = await createOrder(db, c.id, { items: [{ key: p, qty: 1 }], credit: 100 })
    await db.query("UPDATE public.credit_lots SET expires_at = now() - interval '1 minute' WHERE id=$1", [lots[0].id])
    await db.query("SELECT public.cancel_order_unpaid($1, NULL, 'expired while pending', 'cancelled')", [r2.order_id])
    assert.equal(await balance(c.id), 150, 'only non-expired Lot B remains spendable')
  })

  test('refund edge cases: expired reward not double-deducted; partially spent reward flags unrecovered_reward_amount without touching unrelated credit', async () => {
    const admin = await addAdmin(db, 'RefEdgeAdmin')
    // Case A: referral reward expired before refund -> NOT deducted twice
    const oA = await addCustomer(db, 'ExpRefOwner', { credit: 500 })
    const fA = await addCustomer(db, 'ExpRefFriend')
    await newCoupon(oA.id, 'EXPREF01')
    const rA = await createOrder(db, fA.id, { items: [{ key: p, qty: 1 }], coupon: 'EXPREF01' })
    await db.query('SELECT public.settle_order_payment($1,$2,NULL,NULL)', [rA.order_id, admin.id])
    assert.equal(await balance(oA.id), 700)
    await db.query("UPDATE public.credit_lots SET expires_at = now() - interval '1 day' WHERE order_id=$1 AND source='referral_reward'", [rA.order_id])
    await db.query("SELECT public.request_refund($1,$2,'late refund',NULL)", [rA.order_id, admin.id])
    await db.query("SELECT public.complete_refund($1,$2,'CASH-EXP-1',NULL,FALSE)", [rA.order_id, admin.id])
    assert.equal(await balance(oA.id), 500, 'unrelated 500 balance untouched; expired 200 deducted only once')
    const redA = await one('SELECT reward_reversal_status, unrecovered_reward_amount FROM public.coupon_redemptions WHERE order_id=$1', [rA.order_id])
    assert.equal(redA.reward_reversal_status, 'already_expired')
    assert.equal(Number(redA.unrecovered_reward_amount), 0)

    // Case B: owner spent 120 of the 200 reward (80 left on that lot) + also has 500 unrelated credit -> refund recovers ONLY the 80 from that lot and flags 120 for manual review
    const oB = await addCustomer(db, 'PartRefOwner')
    const fB = await addCustomer(db, 'PartRefFriend')
    await newCoupon(oB.id, 'PARTREF1')
    const rB = await createOrder(db, fB.id, { items: [{ key: p, qty: 1 }], coupon: 'PARTREF1' })
    await db.query('SELECT public.settle_order_payment($1,$2,NULL,NULL)', [rB.order_id, admin.id])
    await createOrder(db, oB.id, { items: [{ key: p, qty: 1 }], credit: 120 }) // spends 120 of the 200 reward lot -> 80 left
    await db.query("SELECT public.admin_adjust_credit($1, 500, 'unrelated credit', $2, 'unrel-500-key')", [oB.id, admin.id])
    assert.equal(await balance(oB.id), 580)
    await db.query("SELECT public.request_refund($1,$2,'refund after partial spend',NULL)", [rB.order_id, admin.id])
    await db.query("SELECT public.complete_refund($1,$2,'CASH-PART-1',NULL,FALSE)", [rB.order_id, admin.id])
    assert.equal(await balance(oB.id), 500, 'only the 80 remaining in THAT lot reversed; unrelated 500 untouched')
    const redB = await one('SELECT reward_reversal_status, unrecovered_reward_amount FROM public.coupon_redemptions WHERE order_id=$1', [rB.order_id])
    assert.equal(redB.reward_reversal_status, 'needs_owner_review')
    assert.equal(Number(redB.unrecovered_reward_amount), 120)
  })

  test('cancelling releases the coupon reservation and returns spent credit', async () => {
    const owner = await addCustomer(db, 'Owner3')
    const f = await addCustomer(db, 'F3', { credit: 300 })
    const f2 = await addCustomer(db, 'F3b')
    await newCoupon(owner.id, 'RELEASE1')
    const r = await createOrder(db, f.id, { items: [{ key: p, qty: 1 }], coupon: 'RELEASE1', credit: 300 })
    assert.equal(await balance(f.id), 0)
    await db.query("SELECT public.cancel_order_unpaid($1,NULL,'customer changed mind','cancelled')", [r.order_id])
    assert.equal(await balance(f.id), 300, 'credit restored')
    await db.query("SELECT public.cancel_order_unpaid($1,NULL,'again','cancelled')", [r.order_id]) // idempotent
    assert.equal(await balance(f.id), 300, 'released only once')
    const r2 = await createOrder(db, f2.id, { items: [{ key: p, qty: 1 }], coupon: 'RELEASE1' })
    assert.equal(Number(r2.discount), 100, 'coupon usable again after release')
  })

  test('settlement refuses an amount below the order total', async () => {
    const c = await addCustomer(db, 'Underpay')
    const r = await createOrder(db, c.id, { items: [{ key: p, qty: 1 }] })
    await assert.rejects(db.query('SELECT public.settle_order_payment($1,NULL,NULL,10)', [r.order_id]), /ERR:amount_mismatch/)
    assert.equal((await one('SELECT payment_status FROM public.orders WHERE id=$1', [r.order_id])).payment_status, 'pending')
  })

  test('refund reverses reward + returns spent credit; spent rewards are flagged, never driven negative', async () => {
    const admin = await addAdmin(db, 'Refunder')
    const owner = await addCustomer(db, 'Owner4')
    const friend = await addCustomer(db, 'Friend4', { credit: 100 })
    await newCoupon(owner.id, 'REFUND01')
    const r = await createOrder(db, friend.id, { items: [{ key: p, qty: 1 }], coupon: 'REFUND01', credit: 100 })
    await db.query('SELECT public.settle_order_payment($1,$2,NULL,NULL)', [r.order_id, admin.id])
    assert.equal(await balance(owner.id), 200)
    await assert.rejects(db.query("SELECT public.cancel_order_unpaid($1,$2,'x','cancelled')", [r.order_id, admin.id]), /ERR:use_refund/)
    await assert.rejects(db.query("SELECT public.refund_order($1,$2,'x')", [r.order_id, admin.id]), /ERR:use_two_step_refund/)
    await assert.rejects(db.query("SELECT public.request_refund($1,$2,'not an admin',NULL)", [r.order_id, friend.id]), /ERR:not_admin/)
    await assert.rejects(db.query("SELECT public.complete_refund($1,$2,'REF-1',NULL,FALSE)", [r.order_id, admin.id]), /ERR:refund_not_requested/)

    // Step 1: request refund -> moves to refund_pending; rewards & credit are NOT reversed until funds are confirmed returned
    await db.query("SELECT public.request_refund($1,$2,'customer requested cash refund',NULL)", [r.order_id, admin.id])
    assert.equal((await one('SELECT payment_status FROM public.orders WHERE id=$1', [r.order_id])).payment_status, 'refund_pending')
    assert.equal(await balance(owner.id), 200, 'reward stays until refund completion')
    assert.equal(await balance(friend.id), 0, 'spent credit stays until refund completion')

    // Step 2: complete refund -> reverses reward & returns spent credit; idempotent on repeat
    await db.query("SELECT public.complete_refund($1,$2,'CASH-RCPT-1',NULL,FALSE)", [r.order_id, admin.id])
    assert.equal((await one('SELECT payment_status FROM public.orders WHERE id=$1', [r.order_id])).payment_status, 'refunded')
    assert.equal(await balance(owner.id), 0, 'reward reversed')
    assert.equal(await balance(friend.id), 100, 'spent credit returned')
    await db.query("SELECT public.complete_refund($1,$2,'CASH-RCPT-1',NULL,FALSE)", [r.order_id, admin.id]) // idempotent
    assert.equal(await balance(friend.id), 100)

    // Owner already spent the reward -> not reversed, flagged, balance stays >= 0.
    const owner2 = await addCustomer(db, 'Owner5')
    const friend2 = await addCustomer(db, 'Friend5')
    await newCoupon(owner2.id, 'REFUND02')
    const r2 = await createOrder(db, friend2.id, { items: [{ key: p, qty: 1 }], coupon: 'REFUND02' })
    await db.query('SELECT public.settle_order_payment($1,$2,NULL,NULL)', [r2.order_id, admin.id])
    await createOrder(db, owner2.id, { items: [{ key: p, qty: 1 }], credit: 200 }) // owner spends the 200 reward
    assert.equal(await balance(owner2.id), 0)
    await db.query("SELECT public.request_refund($1,$2,'refund after reward spent',NULL)", [r2.order_id, admin.id])
    await db.query("SELECT public.complete_refund($1,$2,'CASH-RCPT-2',NULL,FALSE)", [r2.order_id, admin.id])
    assert.equal(await balance(owner2.id), 0)
    assert.equal((await one('SELECT reward_reversal_status s FROM public.coupon_redemptions WHERE order_id=$1', [r2.order_id])).s, 'needs_owner_review')

    // Stripe order: manual completion without provider confirmation is refused
    const sOrder = await createOrder(db, friend2.id, { items: [{ key: p, qty: 1 }], method: 'stripe' })
    await db.query('SELECT public.settle_order_payment($1,NULL,$2,NULL)', [sOrder.order_id, 'cs_test_1'])
    await db.query("SELECT public.request_refund($1,$2,'stripe refund requested',NULL)", [sOrder.order_id, admin.id])
    await assert.rejects(db.query("SELECT public.complete_refund($1,$2,'manual-ref',NULL,FALSE)", [sOrder.order_id, admin.id]), /ERR:stripe_refund_requires_provider_confirmation/)
    await db.query("SELECT public.complete_refund($1,NULL,'ch_refunded_1',1000,TRUE)", [sOrder.order_id])
    assert.equal((await one('SELECT payment_status FROM public.orders WHERE id=$1', [sOrder.order_id])).payment_status, 'refunded')
  })
})

describe('F. Subscriptions, deals, payments, fulfilment', () => {
  test('subscriptions stay inactive until payment is verified; cancellation cancels them', async () => {
    const plan = await addProduct(db, { name: 'Test Plan', price: 4400, slug: 'plan-test', category: 'subscription' })
    const c = await addCustomer(db, 'Subscriber')
    const r = await createOrder(db, c.id, { items: [{ key: 'plan-test', qty: 1 }] })
    let sub = await one('SELECT status, customer_id FROM public.weekly_subscriptions WHERE order_id=$1', [r.order_id])
    assert.deepEqual([sub.status, sub.customer_id], ['pending_payment', c.id])
    await db.query('SELECT public.settle_order_payment($1,NULL,NULL,NULL)', [r.order_id])
    sub = await one('SELECT status, start_date FROM public.weekly_subscriptions WHERE order_id=$1', [r.order_id])
    assert.equal(sub.status, 'active')
    const r2 = await createOrder(db, c.id, { items: [{ key: plan, qty: 1 }] })
    await db.query("SELECT public.cancel_order_unpaid($1,NULL,'x','cancelled')", [r2.order_id])
    assert.equal((await one('SELECT status FROM public.weekly_subscriptions WHERE order_id=$1', [r2.order_id])).status, 'cancelled')
    assert.equal((await one("SELECT count(*)::int n FROM public.weekly_subscriptions WHERE order_id=$1 AND status='active'", [r.order_id])).n, 1)
  })

  test('deal restrictions: scope, minimum order, expiry, caps', async () => {
    const soup = await addProduct(db, { name: 'DealSoup', price: 500, slug: 'deal-soup', category: 'starter' })
    const main = await addProduct(db, { name: 'DealMain', price: 1000, slug: 'deal-main', category: 'main' })
    const mk = async (cols) => (await one(
      `INSERT INTO public.deals (title, discount_type, discount_value, applies_to, item_id, category, min_order_amount, max_discount_amount, starts_at, ends_at, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() - interval '1 hour', $9, true) RETURNING id`,
      [cols.title, cols.type, cols.value, cols.applies, cols.item || null, cols.category || null, cols.min || 0, cols.max || null, cols.ends || null])).id
    const c = await addCustomer(db, 'DealHunter')
    const items = [{ key: soup, qty: 1 }, { key: main, qty: 1 }]

    const itemDeal = await mk({ title: 'soup 50%', type: 'percentage', value: 50, applies: 'item', item: soup })
    assert.equal(Number((await createOrder(db, c.id, { items, deal: itemDeal })).discount), 250, 'item deal only discounts that item')

    const catDeal = await mk({ title: 'mains flat', type: 'flat', value: 300, applies: 'category', category: 'main' })
    assert.equal(Number((await createOrder(db, c.id, { items, deal: catDeal })).discount), 300)

    const capped = await mk({ title: 'capped', type: 'percentage', value: 100, applies: 'storewide', max: 120 })
    assert.equal(Number((await createOrder(db, c.id, { items, deal: capped })).discount), 120)

    const minDeal = await mk({ title: 'min', type: 'flat', value: 50, applies: 'storewide', min: 99999 })
    await assert.rejects(createOrder(db, c.id, { items, deal: minDeal }), /ERR:deal_minimum_not_met/)
    const expired = await mk({ title: 'expired', type: 'flat', value: 50, applies: 'storewide', ends: new Date(Date.now() - 60000).toISOString() })
    await assert.rejects(createOrder(db, c.id, { items, deal: expired }), /ERR:invalid_deal/)
    await assert.rejects(createOrder(db, c.id, { items, deal: uuid() }), /ERR:invalid_deal/)

    const huge = await mk({ title: 'huge flat', type: 'flat', value: 99999, applies: 'storewide' })
    const r = await createOrder(db, c.id, { items, deal: huge })
    assert.equal(Number(r.total), 0, 'discount can never exceed the subtotal / go negative')
  })

  test('JazzCash: reference required, duplicate references rejected, proof moves state, admin verifies', async () => {
    const p = await addProduct(db, { name: 'JazzDish', price: 800, slug: 'jazz-dish' })
    const c = await addCustomer(db, 'Jazzer')
    const other = await addCustomer(db, 'Jazzer2')
    await assert.rejects(createOrder(db, c.id, { items: [{ key: p, qty: 1 }], method: 'jazzcash' }), /ERR:payment_reference_required/)
    const r = await createOrder(db, c.id, { items: [{ key: p, qty: 1 }], method: 'jazzcash', ref: 'tid123456789' })
    assert.equal(r.payment_status, 'pending')
    await assert.rejects(createOrder(db, other.id, { items: [{ key: p, qty: 1 }], method: 'jazzcash', ref: 'TID123456789' }), /uq_payment_ref_live|duplicate key/)
    await assert.rejects(db.query('SELECT public.mark_proof_submitted($1,$2)', [r.order_id, other.id]), /ERR:order_not_found/)
    await db.query('SELECT public.mark_proof_submitted($1,$2)', [r.order_id, c.id])
    assert.equal((await one('SELECT payment_status FROM public.orders WHERE id=$1', [r.order_id])).payment_status, 'proof_submitted')
    await db.query('SELECT public.settle_order_payment($1,NULL,NULL,800)', [r.order_id])
    assert.equal((await one('SELECT payment_status FROM public.orders WHERE id=$1', [r.order_id])).payment_status, 'verified')
  })

  test('fulfilment transitions follow the matrix, are admin-only, and fulfilment never changes payment status', async () => {
    const p = await addProduct(db, { name: 'FlowDish', price: 100, slug: 'flow-dish' })
    const admin = await addAdmin(db, 'Flow')
    const c = await addCustomer(db, 'Flowee')
    const r = await createOrder(db, c.id, { items: [{ key: p, qty: 1 }] })
    await assert.rejects(db.query("SELECT public.set_fulfilment_status($1,'confirmed',$2)", [r.order_id, c.id]), /ERR:not_admin/)
    await assert.rejects(db.query("SELECT public.set_fulfilment_status($1,'delivered',$2)", [r.order_id, admin.id]), /ERR:invalid_fulfilment_transition/)
    await db.query("SELECT public.set_fulfilment_status($1,'confirmed',$2)", [r.order_id, admin.id])
    let o = await one('SELECT status, fulfilment_status, payment_status FROM public.orders WHERE id=$1', [r.order_id])
    assert.deepEqual([o.status, o.fulfilment_status, o.payment_status], ['confirmed', 'confirmed', 'pending'])
    await db.query("SELECT public.set_fulfilment_status($1,'preparing',$2)", [r.order_id, admin.id])
    await db.query("SELECT public.set_fulfilment_status($1,'delivered',$2)", [r.order_id, admin.id])
    await assert.rejects(db.query("SELECT public.set_fulfilment_status($1,'preparing',$2)", [r.order_id, admin.id]), /ERR:invalid_fulfilment_transition/)
    o = await one('SELECT payment_status FROM public.orders WHERE id=$1', [r.order_id])
    assert.equal(o.payment_status, 'pending', 'delivering an order does not mark it paid')
  })
})

describe('G. Database rate limiting', () => {
  test('allows up to the limit then blocks with retry_after; keys are independent', async () => {
    const hit = async (k) => (await db.query("SELECT * FROM public.rate_limit_hit($1, 3, 60)", [k])).rows[0]
    for (let i = 0; i < 3; i++) assert.equal((await hit('login:a')).allowed, true)
    const blocked = await hit('login:a')
    assert.equal(blocked.allowed, false)
    assert.equal(blocked.retry_after > 0 && blocked.retry_after <= 60, true)
    assert.equal((await hit('login:b')).allowed, true)
    await assert.rejects(db.query("SELECT * FROM public.rate_limit_hit('', 3, 60)"), /invalid/)
    await assert.rejects(db.query("SELECT * FROM public.rate_limit_hit('k', 0, 60)"), /invalid/)
  })
})

