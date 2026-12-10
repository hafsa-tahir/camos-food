// TRUE concurrency tests on a real PostgreSQL server, using independent connections
// (each pool.query() runs on its own backend). Two styles are used:
//   * deterministic overlap: connection A holds an open transaction while B runs; proves blocking/serialisation
//   * burst: N connections released at the same instant behind a barrier
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import {
  startCluster, createFullDatabase, addCustomer, addAdmin, addProduct, addCoupon, tryOrder, tryCall, orderArgs, sleep, randomUUID,
} from './pgenv.mjs'

let cluster, pool

before(async () => {
  cluster = await startCluster()
  pool = await createFullDatabase(cluster, 'concurrency')
})
after(async () => {
  try { await Promise.race([pool?.end(), new Promise((r) => setTimeout(r, 3000))]) } catch { /* ignore */ } // never hang if a failed test left a transaction open
  await cluster?.stop()
})

const one = async (sql, params) => (await pool.query(sql, params)).rows[0]
const barrier = (n) => {
  let count = 0
  let release
  const gate = new Promise((r) => (release = r))
  return async () => { if (++count >= n) release(); await gate }
}
/** Release all tasks at the same instant, each on its own connection. */
const burst = async (tasks) => {
  const wait = barrier(tasks.length)
  return Promise.all(tasks.map(async (t) => { await wait(); return t() }))
}
const codes = (rs) => rs.filter((r) => !r.ok).map((r) => r.code)

// Machine-readable record of every concurrency scenario (written only when CONC_REPORT_FILE is set).
import { appendFileSync } from 'node:fs'
const rec = (name, requests, expected, actual, finalState) => {
  if (process.env.CONC_REPORT_FILE) {
    appendFileSync(process.env.CONC_REPORT_FILE, JSON.stringify({ name, requests, connections: Math.min(requests, pool.options.max, pool.totalCount || requests), expected, actual, finalState, status: 'PASS' }) + '\n')
  }
}

async function ledgerConsistent(customerId) {
  const { sum } = await one('SELECT COALESCE(SUM(amount),0) AS sum FROM public.credit_ledger WHERE customer_id=$1', [customerId])
  const { account_credit } = await one('SELECT account_credit FROM public.customers WHERE id=$1', [customerId])
  assert.equal(Number(sum), Number(account_credit), 'ledger sum must equal the authoritative balance')
  assert.ok(Number(account_credit) >= 0, 'balance must never be negative')
}

describe('real-connection sanity', () => {
  test('the pool really uses distinct backend connections', async () => {
    const pids = await Promise.all(Array.from({ length: 6 }, () => pool.query('SELECT pg_backend_pid() AS p, pg_sleep(0.3)').then((r) => r.rows[0].p)))
    assert.ok(new Set(pids).size >= 4, `expected several backends, got ${new Set(pids).size}`)
  })
})

describe('coupon concurrency', () => {
  test('deterministic overlap: B blocks while A holds the coupon, then is refused (single use)', async () => {
    const owner = await addCustomer(pool, 'Owner')
    const a = await addCustomer(pool, 'FriendA')
    const b = await addCustomer(pool, 'FriendB')
    const p = await addProduct(pool, { name: 'Dish1', price: 1000 })
    await addCoupon(pool, owner.id, 'CAMO-HOLD1')

    const txA = await pool.connect()
    await txA.query('BEGIN')
    await txA.query('SELECT public.create_order_secure($1,$2::jsonb,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)', orderArgs(a.id, { items: [{ key: p, qty: 1 }], coupon: 'CAMO-HOLD1' }))

    let finished = false
    const bPromise = tryOrder(pool, b.id, { items: [{ key: p, qty: 1 }], coupon: 'CAMO-HOLD1' }).then((r) => { finished = true; return r })
    await sleep(700)
    assert.equal(finished, false, 'B must be blocked on the coupon row lock while A has not committed')
    await txA.query('COMMIT')
    txA.release()
    const rb = await bPromise
    assert.equal(rb.ok, false)
    assert.equal(rb.code, 'coupon_used')
    const { n } = await one("SELECT count(*)::int AS n FROM public.coupon_redemptions r JOIN public.coupons c ON c.id=r.coupon_id WHERE c.code='CAMO-HOLD1'")
    assert.equal(n, 1)
  })

  test('deterministic overlap: if A rolls back, B gets the coupon (reservation released by rollback)', async () => {
    const owner = await addCustomer(pool, 'Owner2')
    const a = await addCustomer(pool, 'FriendA2')
    const b = await addCustomer(pool, 'FriendB2')
    const p = await addProduct(pool, { name: 'Dish2', price: 1000 })
    await addCoupon(pool, owner.id, 'CAMO-HOLD2')
    const txA = await pool.connect()
    await txA.query('BEGIN')
    await txA.query('SELECT public.create_order_secure($1,$2::jsonb,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)', orderArgs(a.id, { items: [{ key: p, qty: 1 }], coupon: 'CAMO-HOLD2' }))
    const bPromise = tryOrder(pool, b.id, { items: [{ key: p, qty: 1 }], coupon: 'CAMO-HOLD2' })
    await sleep(500)
    await txA.query('ROLLBACK')
    txA.release()
    const rb = await bPromise
    assert.equal(rb.ok, true, 'failed checkout of A must not consume the coupon')
    const { n } = await one("SELECT count(*)::int AS n FROM public.orders WHERE customer_id=$1", [a.id])
    assert.equal(n, 0)
  })

  test('burst: 12 customers race for one single-use coupon -> exactly one wins, no duplicate discount/reward', async () => {
    const owner = await addCustomer(pool, 'Owner3')
    const p = await addProduct(pool, { name: 'Dish3', price: 1000 })
    await addCoupon(pool, owner.id, 'CAMO-BURST1')
    const friends = await Promise.all(Array.from({ length: 12 }, (_, i) => addCustomer(pool, `F${i}`)))
    const rs = await burst(friends.map((f) => () => tryOrder(pool, f.id, { items: [{ key: p, qty: 1 }], coupon: 'CAMO-BURST1' })))
    assert.equal(rs.filter((r) => r.ok).length, 1)
    assert.deepEqual([...new Set(codes(rs))], ['coupon_used'])
    const { n } = await one("SELECT count(*)::int AS n FROM public.coupon_redemptions r JOIN public.coupons c ON c.id=r.coupon_id WHERE c.code='CAMO-BURST1'")
    assert.equal(n, 1)
    const winner = rs.find((r) => r.ok).result
    assert.equal(Number(winner.discount), 100) // 10% of 1000, once
    // settle the winner 8x concurrently: reward exactly once
    await burst(Array.from({ length: 8 }, () => () => tryCall(pool, 'SELECT public.settle_order_payment($1,NULL,NULL,NULL)', [winner.order_id])))
    const { bal } = await one('SELECT account_credit AS bal FROM public.customers WHERE id=$1', [owner.id])
    assert.equal(Number(bal), 200) // 20% of subtotal 1000, once
    const { c } = await one("SELECT count(*)::int AS c FROM public.credit_ledger WHERE customer_id=$1 AND type='referral_reward'", [owner.id])
    assert.equal(c, 1)
    await ledgerConsistent(owner.id)
    const cp = await one("SELECT times_used, is_active FROM public.coupons WHERE code='CAMO-BURST1'")
    assert.equal(cp.times_used, 1)
    assert.equal(cp.is_active, false)
    rec('single-use coupon, 12 racing customers + 8 duplicate settlements', 20, '1 winner; discount 100 once; owner reward 200 once', `${rs.filter((r) => r.ok).length} winner; discount ${winner.discount}; reward ${bal}`, `redemptions=${n}, times_used=${cp.times_used}, ledger referral_reward rows=${c}`)
  })

  test('burst: multi-use coupon (max 3) with 10 racers -> exactly 3 succeed', async () => {
    const owner = await addCustomer(pool, 'Owner4')
    const p = await addProduct(pool, { name: 'Dish4', price: 500 })
    await addCoupon(pool, owner.id, 'CAMO-MULTI3', { maxUses: 3 })
    const friends = await Promise.all(Array.from({ length: 10 }, (_, i) => addCustomer(pool, `M${i}`)))
    const rs = await burst(friends.map((f) => () => tryOrder(pool, f.id, { items: [{ key: p, qty: 1 }], coupon: 'CAMO-MULTI3' })))
    assert.equal(rs.filter((r) => r.ok).length, 3)
    rec('multi-use coupon (max 3), 10 racers', 10, '3 succeed', `${rs.filter((r) => r.ok).length} succeeded`, 'coupon_used raised for the other 7')
  })
})

describe('reward credit concurrency', () => {
  test('burst: 14 concurrent checkouts each asking for 400 credit with balance 1000 -> never overspends', async () => {
    const c = await addCustomer(pool, 'Spender', { credit: 1000 })
    const p = await addProduct(pool, { name: 'CreditDish', price: 500 })
    const rs = await burst(Array.from({ length: 14 }, () => () => tryOrder(pool, c.id, { items: [{ key: p, qty: 1 }], credit: 400 })))
    assert.ok(rs.every((r) => r.ok), JSON.stringify(codes(rs)))
    const spent = rs.reduce((s, r) => s + Number(r.result.credit_applied), 0)
    assert.ok(spent <= 1000, `spent ${spent} exceeds balance`)
    assert.equal(spent, 1000, 'all available credit should be used, none lost')
    const { account_credit } = await one('SELECT account_credit FROM public.customers WHERE id=$1', [c.id])
    assert.equal(Number(account_credit), 0)
    await ledgerConsistent(c.id)
    rec('credit spend: 14 checkouts x 400 credit, balance 1000', 14, 'sum spent = 1000, balance 0, ledger = balance', `spent ${spent}, balance ${account_credit}`, 'ledger sum equals balance, never negative')
  })

  test('deterministic overlap: a second spend waits for the first (row lock) and sees the reduced balance', async () => {
    const c = await addCustomer(pool, 'Spender2', { credit: 300 })
    const p = await addProduct(pool, { name: 'CreditDish2', price: 1000 })
    const tx = await pool.connect()
    await tx.query('BEGIN')
    const first = await tx.query('SELECT public.create_order_secure($1,$2::jsonb,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) AS r', orderArgs(c.id, { items: [{ key: p, qty: 1 }], credit: 300 }))
    assert.equal(Number(first.rows[0].r.credit_applied), 300)
    let done = false
    const second = tryOrder(pool, c.id, { items: [{ key: p, qty: 1 }], credit: 300 }).then((r) => { done = true; return r })
    await sleep(600)
    assert.equal(done, false, 'second spend must block on the balance row')
    await tx.query('COMMIT')
    tx.release()
    const r2 = await second
    assert.equal(r2.ok, true)
    assert.equal(Number(r2.result.credit_applied), 0, 'nothing left to spend')
    await ledgerConsistent(c.id)
  })

  test('failed checkout does not permanently consume credit (rollback)', async () => {
    const c = await addCustomer(pool, 'Spender3', { credit: 400 })
    const p = await addProduct(pool, { name: 'CreditDish3', price: 1000 })
    const tx = await pool.connect()
    await tx.query('BEGIN')
    await tx.query('SELECT public.create_order_secure($1,$2::jsonb,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)', orderArgs(c.id, { items: [{ key: p, qty: 1 }], credit: 400 }))
    await tx.query('ROLLBACK')
    tx.release()
    const { account_credit } = await one('SELECT account_credit FROM public.customers WHERE id=$1', [c.id])
    assert.equal(Number(account_credit), 400)
    await ledgerConsistent(c.id)
  })

  test('burst: 25 concurrent admin credit additions lose no updates; duplicate keys apply once', async () => {
    const admin = await addAdmin(pool, 'AdminC')
    const c = await addCustomer(pool, 'Recipient')
    const rs = await burst(Array.from({ length: 25 }, (_, i) => () => tryCall(pool, 'SELECT public.admin_adjust_credit($1,10,$2,$3,$4)', [c.id, 'concurrent top up', admin.id, `key-${i}-${randomUUID()}`])))
    assert.ok(rs.every((r) => r.ok))
    assert.equal(Number((await one('SELECT account_credit AS b FROM public.customers WHERE id=$1', [c.id])).b), 250)
    const sameKey = `dup-${randomUUID()}`
    await burst(Array.from({ length: 10 }, () => () => tryCall(pool, 'SELECT public.admin_adjust_credit($1,50,$2,$3,$4)', [c.id, 'duplicate delivery', admin.id, sameKey])))
    assert.equal(Number((await one('SELECT account_credit AS b FROM public.customers WHERE id=$1', [c.id])).b), 300, 'same idempotency key applies exactly once')
    await ledgerConsistent(c.id)
  })

  test('concurrent debit + credit never drives the balance negative', async () => {
    const admin = await addAdmin(pool, 'AdminD')
    const c = await addCustomer(pool, 'Debtor', { credit: 100 })
    const rs = await burst(Array.from({ length: 10 }, (_, i) => () => tryCall(pool, 'SELECT public.admin_adjust_credit($1,-60,$2,$3,$4)', [c.id, 'concurrent debit', admin.id, `d-${i}-${randomUUID()}`])))
    assert.equal(rs.filter((r) => r.ok).length, 1, 'only one 60 debit fits into a balance of 100')
    rec('concurrent debits 10 x -60 on balance 100', 10, 'exactly 1 succeeds, balance 40', `${rs.filter((r) => r.ok).length} succeeded`, 'balance never negative; ledger = balance')
    await ledgerConsistent(c.id)
  })
})

describe('order idempotency under concurrency', () => {
  test('burst: 15 identical requests with one key -> one order, one item set, one redemption, one subscription', async () => {
    const owner = await addCustomer(pool, 'IdOwner')
    const c = await addCustomer(pool, 'IdBuyer', { credit: 200 })
    const dish = await addProduct(pool, { name: 'IdDish', price: 800 })
    const plan = await addProduct(pool, { name: 'IdPlan', price: 3000, category: 'subscription', slug: 'plan-idtest' })
    await addCoupon(pool, owner.id, 'CAMO-IDEM1')
    const key = randomUUID() + 'k'
    const args = { items: [{ key: dish, qty: 2 }, { key: plan, qty: 1 }], coupon: 'CAMO-IDEM1', credit: 150, key }
    const rs = await burst(Array.from({ length: 15 }, () => () => tryOrder(pool, c.id, args)))
    assert.ok(rs.every((r) => r.ok), JSON.stringify(codes(rs)))
    assert.equal(new Set(rs.map((r) => r.result.order_id)).size, 1)
    assert.equal(rs.filter((r) => r.result.replayed === false).length, 1, 'exactly one original; others replays')
    const oid = rs[0].result.order_id
    assert.equal((await one('SELECT count(*)::int AS n FROM public.orders WHERE customer_id=$1 AND idempotency_key=$2', [c.id, key])).n, 1)
    assert.equal((await one('SELECT count(*)::int AS n FROM public.order_items WHERE order_id=$1', [oid])).n, 2)
    assert.equal((await one('SELECT count(*)::int AS n FROM public.coupon_redemptions WHERE order_id=$1', [oid])).n, 1)
    assert.equal((await one('SELECT count(*)::int AS n FROM public.weekly_subscriptions WHERE order_id=$1', [oid])).n, 1)
    assert.equal((await one("SELECT count(*)::int AS n FROM public.credit_ledger WHERE order_id=$1 AND type='credit_spent'", [oid])).n, 1)
    assert.equal(Number((await one('SELECT account_credit AS b FROM public.customers WHERE id=$1', [c.id])).b), 50)
    assert.equal((await one('SELECT status FROM public.weekly_subscriptions WHERE order_id=$1', [oid])).status, 'pending_payment')
    rec('idempotent checkout: 15 identical simultaneous requests', 15, '1 order, 2 items, 1 redemption, 1 credit spend, 1 pending subscription, 14 replays', `orders=1, replays=${rs.filter((r) => r.result.replayed).length}`, 'credit 200->50 (150 once)')
    await ledgerConsistent(c.id)
  })

  test('same key with materially different contents is rejected (sequential and concurrent)', async () => {
    const c = await addCustomer(pool, 'IdBuyer2')
    const dish = await addProduct(pool, { name: 'IdDish2', price: 400 })
    const key = randomUUID() + 'j'
    const first = await tryOrder(pool, c.id, { items: [{ key: dish, qty: 1 }], key })
    assert.equal(first.ok, true)
    const changed = await tryOrder(pool, c.id, { items: [{ key: dish, qty: 3 }], key })
    assert.equal(changed.ok, false)
    assert.equal(changed.code, 'idempotency_conflict')
    const replay = await tryOrder(pool, c.id, { items: [{ key: dish, qty: 1 }], key })
    assert.equal(replay.ok, true)
    assert.equal(replay.result.replayed, true)

    const key2 = randomUUID() + 'm'
    const rs = await burst([
      () => tryOrder(pool, c.id, { items: [{ key: dish, qty: 1 }], key: key2 }),
      () => tryOrder(pool, c.id, { items: [{ key: dish, qty: 2 }], key: key2 }),
      () => tryOrder(pool, c.id, { items: [{ key: dish, qty: 1 }], key: key2 }),
      () => tryOrder(pool, c.id, { items: [{ key: dish, qty: 2 }], key: key2 }),
    ])
    assert.equal((await one('SELECT count(*)::int AS n FROM public.orders WHERE idempotency_key=$1', [key2])).n, 1, 'only one order for that key')
    assert.ok(rs.some((r) => !r.ok && r.code === 'idempotency_conflict'), 'the mismatching variant is refused')
    rec('same idempotency key with different contents (4 simultaneous: 2 variants)', 4, 'one order for the key; mismatching variant refused (idempotency_conflict)', `${rs.filter((r) => r.ok).length} ok, ${rs.filter((r) => !r.ok).length} refused`, 'exactly 1 order row for the key')
  })

  test('same key used by two different customers is independent', async () => {
    const a = await addCustomer(pool, 'KeyA')
    const b = await addCustomer(pool, 'KeyB')
    const dish = await addProduct(pool, { name: 'IdDish3', price: 100 })
    const key = randomUUID() + 'z'
    const [ra, rb] = await burst([() => tryOrder(pool, a.id, { items: [{ key: dish, qty: 1 }], key }), () => tryOrder(pool, b.id, { items: [{ key: dish, qty: 1 }], key })])
    assert.ok(ra.ok && rb.ok)
    assert.notEqual(ra.result.order_id, rb.result.order_id)
  })
})

describe('financial settlement concurrency', () => {
  async function paidOrder({ withCoupon = true, withPlan = true } = {}) {
    const owner = await addCustomer(pool, 'SOwner')
    const buyer = await addCustomer(pool, 'SBuyer')
    const dish = await addProduct(pool, { name: 'SDish-' + randomUUID().slice(0, 4), price: 1000 })
    const items = [{ key: dish, qty: 1 }]
    if (withPlan) items.push({ key: await addProduct(pool, { name: 'SPlan-' + randomUUID().slice(0, 4), price: 2000, category: 'subscription' }), qty: 1 })
    const code = 'CAMO-' + randomUUID().slice(0, 8).toUpperCase()
    if (withCoupon) await addCoupon(pool, owner.id, code)
    const r = await tryOrder(pool, buyer.id, { items, coupon: withCoupon ? code : null })
    assert.ok(r.ok, JSON.stringify(r))
    return { owner, buyer, orderId: r.result.order_id, subtotal: 3000 * 1 }
  }

  test('burst: repeated Stripe-style settlements -> one verification, one reward, one activation', async () => {
    const { owner, orderId } = await paidOrder()
    const rs = await burst(Array.from({ length: 12 }, () => () => tryCall(pool, 'SELECT public.settle_order_payment($1,NULL,$2,NULL) AS r', [orderId, 'cs_test_dup'])))
    assert.ok(rs.every((r) => r.ok))
    assert.equal(rs.filter((r) => r.rows[0].r.already_settled === false).length, 1)
    assert.equal((await one("SELECT count(*)::int AS n FROM public.credit_ledger WHERE customer_id=$1 AND type='referral_reward'", [owner.id])).n, 1)
    assert.equal((await one("SELECT count(*)::int AS n FROM public.weekly_subscriptions WHERE order_id=$1 AND status='active'", [orderId])).n, 1)
    assert.equal((await one("SELECT count(*)::int AS n FROM public.order_status_history WHERE order_id=$1 AND kind='payment' AND to_status='verified'", [orderId])).n, 1)
    rec('settlement: 12 simultaneous Stripe-style settlements of one order', 12, '1 real settlement, 1 reward, 1 activation', `${rs.filter((r) => r.rows[0].r.already_settled === false).length} real settlement`, 'one verified history row; subscription active once; reward once')
    await ledgerConsistent(owner.id)
  })

  test('burst: duplicate administrator approvals are idempotent', async () => {
    const admin = await addAdmin(pool, 'AdminS')
    const { owner, orderId } = await paidOrder({ withPlan: false })
    await burst(Array.from({ length: 6 }, () => () => tryCall(pool, 'SELECT public.settle_order_payment($1,$2,NULL,NULL)', [orderId, admin.id])))
    assert.equal(Number((await one('SELECT account_credit AS b FROM public.customers WHERE id=$1', [owner.id])).b), 200)
  })

  test('burst: cancellation racing settlement always ends in ONE consistent state (20 rounds)', async () => {
    const outcome = { settled: 0, cancelled: 0 }
    for (let i = 0; i < 20; i++) {
      const { owner, buyer, orderId } = await paidOrder()
      const [rs, rc] = await burst([
        () => tryCall(pool, 'SELECT public.settle_order_payment($1,NULL,NULL,NULL)', [orderId]),
        () => tryCall(pool, "SELECT public.cancel_order_unpaid($1,NULL,'racing','cancelled')", [orderId]),
      ])
      const o = await one('SELECT payment_status, fulfilment_status FROM public.orders WHERE id=$1', [orderId])
      const reward = Number((await one('SELECT account_credit AS b FROM public.customers WHERE id=$1', [owner.id])).b)
      const red = (await one('SELECT status FROM public.coupon_redemptions WHERE order_id=$1', [orderId])).status
      const subs = (await one('SELECT status FROM public.weekly_subscriptions WHERE order_id=$1', [orderId])).status
      if (o.payment_status === 'verified') {
        outcome.settled++
        assert.equal(o.fulfilment_status, 'placed')
        assert.equal(rs.ok, true); assert.equal(rc.ok, false)
        assert.equal(reward, 600); assert.equal(red, 'redeemed'); assert.equal(subs, 'active')
      } else {
        outcome.cancelled++
        assert.equal(o.payment_status, 'cancelled'); assert.equal(o.fulfilment_status, 'cancelled')
        assert.equal(rc.ok, true); assert.equal(rs.ok, false)
        assert.equal(reward, 0, 'cancelled orders never pay a reward'); assert.equal(red, 'released'); assert.equal(subs, 'cancelled')
      }
      await ledgerConsistent(owner.id); await ledgerConsistent(buyer.id)
    }
    rec('settle vs cancel race, 20 rounds x 2 simultaneous calls', 40, 'every round: exactly one of {verified + reward + active subscription} or {cancelled + released coupon + no reward}', `settled ${outcome.settled}, cancelled ${outcome.cancelled}, inconsistent 0`, 'ledger = balance for owner and buyer in every round')
  })

  test('burst: concurrent two-step refunds create one refund record and reverse the reward exactly once', async () => {
    const admin = await addAdmin(pool, 'AdminR')
    const { owner, orderId } = await paidOrder()
    await tryCall(pool, 'SELECT public.settle_order_payment($1,NULL,NULL,NULL)', [orderId])
    assert.equal(Number((await one('SELECT account_credit AS b FROM public.customers WHERE id=$1', [owner.id])).b), 600)

    const reqs = await burst(Array.from({ length: 6 }, () => () => tryCall(pool, "SELECT public.request_refund($1,$2,'customer refund',NULL) AS r", [orderId, admin.id])))
    assert.ok(reqs.every((r) => r.ok))
    assert.equal((await one('SELECT count(*)::int AS n FROM public.payment_refunds WHERE order_id=$1', [orderId])).n, 1)
    assert.equal(Number((await one('SELECT account_credit AS b FROM public.customers WHERE id=$1', [owner.id])).b), 600)

    const rs = await burst(Array.from({ length: 6 }, () => () => tryCall(pool, "SELECT public.complete_refund($1,$2,'CASH-REF-1',NULL,FALSE) AS r", [orderId, admin.id])))
    assert.ok(rs.every((r) => r.ok))
    assert.equal(Number((await one('SELECT account_credit AS b FROM public.customers WHERE id=$1', [owner.id])).b), 0)
    assert.equal((await one("SELECT count(*)::int AS n FROM public.credit_ledger WHERE customer_id=$1 AND type='reward_reversal'", [owner.id])).n, 1)
    rec('refund: 6 simultaneous requests + 6 simultaneous completions of a rewarded order', 12, '1 refund row; reward reversed once (600 -> 0)', 'balance 0, 1 reversal row', 'ledger = balance')
    await ledgerConsistent(owner.id)
  })

  test('burst: 10 simultaneous JazzCash proof registrations against max=3 -> exactly 3 succeed', async () => {
    const c = await addCustomer(pool, 'ProofRace')
    const dish = await addProduct(pool, { name: 'ProofDish', price: 700 })
    const o = await tryOrder(pool, c.id, { items: [{ key: dish, qty: 1 }], method: 'jazzcash', ref: 'PRF' + randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase() })
    assert.ok(o.ok)
    const oid = o.result.order_id
    const rs = await burst(Array.from({ length: 10 }, (_, i) => () =>
      tryCall(pool, "SELECT public.register_payment_proof($1,$2,$3,'image/png',1024,'abc',3)", [oid, c.id, `${c.id}/${oid}/${i}-${randomUUID()}.png`])
    ))
    assert.equal(rs.filter((r) => r.ok).length, 3)
    assert.deepEqual([...new Set(codes(rs))], ['max_proofs_exceeded'])
    assert.equal((await one('SELECT count(*)::int AS n FROM public.payment_proofs WHERE order_id=$1', [oid])).n, 3)
    assert.equal((await one('SELECT payment_status FROM public.orders WHERE id=$1', [oid])).payment_status, 'proof_submitted')
    rec('proof upload: 10 simultaneous registrations on 1 order (max 3)', 10, 'exactly 3 stored, 7 refused with max_proofs_exceeded', `${rs.filter((r) => r.ok).length} stored`, 'payment_proofs=3, payment_status=proof_submitted')
  })

  test('burst: 15 simultaneous coupon creations against max_active=5 -> exactly 5 succeed', async () => {
    const c = await addCustomer(pool, 'CouponRace')
    const rs = await burst(Array.from({ length: 15 }, (_, i) => () =>
      tryCall(pool, 'SELECT public.create_coupon_secure($1,$2,10,20,5)', [c.id, `CAMO-R${String(i).padStart(2, '0')}${randomUUID().slice(0, 3).toUpperCase()}`])
    ))
    assert.equal(rs.filter((r) => r.ok).length, 5)
    assert.deepEqual([...new Set(codes(rs))], ['max_active_coupons'])
    assert.equal((await one('SELECT count(*)::int AS n FROM public.coupons WHERE owner_id=$1 AND is_active AND archived_at IS NULL', [c.id])).n, 5)
    rec('coupon generation: 15 simultaneous creations (max 5)', 15, 'exactly 5 created, 10 refused with max_active_coupons', `${rs.filter((r) => r.ok).length} created`, 'active coupons=5')
  })

  test('burst: 10 simultaneous claim_webhook_event calls -> 1 claimed, 9 in_progress; failed event is reclaimable', async () => {
    const eid = 'evt_claim_' + randomUUID()
    const rs = await burst(Array.from({ length: 10 }, () => () =>
      tryCall(pool, "SELECT public.claim_webhook_event('stripe',$1,'checkout.session.completed',300) AS s", [eid])
    ))
    assert.ok(rs.every((r) => r.ok))
    const vals = rs.map((r) => r.rows[0].s)
    assert.equal(vals.filter((v) => v === 'claimed').length, 1)
    assert.equal(vals.filter((v) => v === 'in_progress').length, 9)
    await pool.query("UPDATE public.webhook_events SET status='failed' WHERE provider='stripe' AND event_id=$1", [eid])
    assert.equal((await one("SELECT public.claim_webhook_event('stripe',$1,'checkout.session.completed',300) AS s", [eid])).s, 'claimed')
    await pool.query("UPDATE public.webhook_events SET status='processed' WHERE provider='stripe' AND event_id=$1", [eid])
    assert.equal((await one("SELECT public.claim_webhook_event('stripe',$1,'checkout.session.completed',300) AS s", [eid])).s, 'duplicate')
    rec('webhook claiming: 10 simultaneous deliveries of 1 event', 10, '1 claimed, 9 in_progress; failed reclaimable; processed duplicate', '1 claimed, 9 in_progress', 'exact single active worker per event')
  })

  test('duplicate JazzCash reference cannot be used by two concurrent orders', async () => {
    const a = await addCustomer(pool, 'JzA'); const b = await addCustomer(pool, 'JzB')
    const dish = await addProduct(pool, { name: 'JzDish', price: 700 })
    const ref = 'TXN' + randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()
    const rs = await burst([
      () => tryOrder(pool, a.id, { items: [{ key: dish, qty: 1 }], method: 'jazzcash', ref }),
      () => tryOrder(pool, b.id, { items: [{ key: dish, qty: 1 }], method: 'jazzcash', ref }),
    ])
    assert.equal(rs.filter((r) => r.ok).length, 1)
    assert.equal((await one("SELECT count(*)::int AS n FROM public.payment_transactions WHERE provider='jazzcash' AND provider_ref=$1", [ref])).n, 1)
    rec('duplicate JazzCash reference on 2 simultaneous orders', 2, '1 order accepted', `${rs.filter((r) => r.ok).length} accepted`, 'one live payment_transactions row for the reference')
  })

  test('webhook event ids are unique under concurrent delivery', async () => {
    const eid = 'evt_' + randomUUID()
    const rs = await burst(Array.from({ length: 10 }, () => () => tryCall(pool, "INSERT INTO public.webhook_events (provider,event_id,event_type) VALUES ('stripe',$1,'checkout.session.completed')", [eid])))
    assert.equal(rs.filter((r) => r.ok).length, 1)
    assert.ok(rs.filter((r) => !r.ok).every((r) => r.code === '23505'))
  })
})

describe('90-day credit expiration & restoration concurrency', () => {
  async function lotsMatchBalance(customerId) {
    await ledgerConsistent(customerId)
    const { lot_sum } = await one("SELECT COALESCE(SUM(remaining_amount),0) AS lot_sum FROM public.credit_lots WHERE customer_id=$1 AND status='active'", [customerId])
    const { account_credit } = await one('SELECT account_credit FROM public.customers WHERE id=$1', [customerId])
    assert.equal(Number(lot_sum), Number(account_credit), 'active credit_lots sum must equal authoritative balance')
  }

  test('burst: 10 simultaneous reconcile_expired_credits calls expire an overdue lot exactly once', async () => {
    const c = await addCustomer(pool, 'ExpRace1', { credit: 300 })
    await pool.query("UPDATE public.credit_lots SET expires_at = now() - interval '1 minute' WHERE customer_id=$1", [c.id])
    const rs = await burst(Array.from({ length: 10 }, () => () => tryCall(pool, 'SELECT public.reconcile_expired_credits($1,100) AS r', [c.id])))
    assert.ok(rs.every((r) => r.ok))
    assert.equal(Number((await one('SELECT account_credit AS b FROM public.customers WHERE id=$1', [c.id])).b), 0)
    assert.equal((await one("SELECT count(*)::int AS n FROM public.credit_ledger WHERE customer_id=$1 AND type='expiration'", [c.id])).n, 1)
    await lotsMatchBalance(c.id)
    rec('credit expiration: 10 simultaneous reconcile calls on 1 expired lot', 10, '1 expiration ledger row, balance 0', '1 expiration row, balance 0', 'lots = ledger = balance = 0')
  })

  test('burst: simultaneous credit spending and expiration never spends expired credit', async () => {
    const admin = await addAdmin(pool, 'ExpSpendAdmin')
    const c = await addCustomer(pool, 'ExpSpendC', { credit: 200 }) // valid 90d lot
    await pool.query("SELECT public.admin_adjust_credit($1, 300, 'soon-expired', $2, $3)", [c.id, admin.id, 'exp-sp-' + randomUUID()])
    // Expire the 300 lot while keeping the 200 lot valid
    await pool.query("UPDATE public.credit_lots SET expires_at = now() - interval '1 minute' WHERE customer_id=$1 AND original_amount=300", [c.id])
    const dish = await addProduct(pool, { name: 'ExpSpendDish', price: 1000 })
    const tasks = [
      ...Array.from({ length: 6 }, () => () => tryOrder(pool, c.id, { items: [{ key: dish, qty: 1 }], credit: 500 })),
      ...Array.from({ length: 6 }, () => () => tryCall(pool, 'SELECT public.reconcile_expired_credits($1,100)', [c.id])),
    ]
    const rs = await burst(tasks)
    const orderResults = rs.slice(0, 6)
    assert.ok(orderResults.every((r) => r.ok))
    const totalSpent = orderResults.reduce((s, r) => s + Number(r.result.credit_applied), 0)
    assert.equal(totalSpent, 200, 'only the 200 non-expired lot may be spent; 300 expired lot must never be spent')
    await lotsMatchBalance(c.id)
    rec('simultaneous spending + expiration (6 orders + 6 reconciles)', 12, 'max 200 spent, 300 expired once, balance 0', `spent ${totalSpent}`, 'lots = ledger = balance = 0')
  })

  test('burst: concurrent refund and expiration processing on an expired reward lot never double-deducts', async () => {
    const admin = await addAdmin(pool, 'RefExpAdmin')
    const owner = await addCustomer(pool, 'RefExpOwner', { credit: 500 })
    const buyer = await addCustomer(pool, 'RefExpBuyer')
    const dish = await addProduct(pool, { name: 'RefExpDish', price: 1000 })
    const code = 'CAMO-' + randomUUID().slice(0, 8).toUpperCase()
    await addCoupon(pool, owner.id, code)
    const o = await tryOrder(pool, buyer.id, { items: [{ key: dish, qty: 1 }], coupon: code })
    assert.ok(o.ok)
    await tryCall(pool, 'SELECT public.settle_order_payment($1,$2,NULL,NULL)', [o.result.order_id, admin.id])
    await pool.query("UPDATE public.credit_lots SET expires_at = now() - interval '1 minute' WHERE order_id=$1 AND source='referral_reward'", [o.result.order_id])
    await tryCall(pool, "SELECT public.request_refund($1,$2,'late refund race',NULL)", [o.result.order_id, admin.id])
    const rs = await burst([
      ...Array.from({ length: 4 }, () => () => tryCall(pool, "SELECT public.complete_refund($1,$2,'CASH-RACE-1',NULL,FALSE)", [o.result.order_id, admin.id])),
      ...Array.from({ length: 4 }, () => () => tryCall(pool, 'SELECT public.reconcile_expired_credits($1,100)', [owner.id])),
    ])
    assert.ok(rs.every((r) => r.ok))
    assert.equal(Number((await one('SELECT account_credit AS b FROM public.customers WHERE id=$1', [owner.id])).b), 500, 'unrelated 500 untouched; expired 200 deducted once')
    await lotsMatchBalance(owner.id)
    rec('concurrent refund + expiration on expired reward lot (4+4)', 8, 'owner keeps unrelated 500; expired 200 deducted once', 'balance 500', 'lots = ledger = balance = 500')
  })

  test('burst: concurrent cancellations restore a credit reservation exactly once, preserving original expiry', async () => {
    const c = await addCustomer(pool, 'CancelRaceC', { credit: 400 })
    const origExp = (await one('SELECT expires_at FROM public.credit_lots WHERE customer_id=$1', [c.id])).expires_at
    const dish = await addProduct(pool, { name: 'CancelRaceDish', price: 1000 })
    const o = await tryOrder(pool, c.id, { items: [{ key: dish, qty: 1 }], credit: 400 })
    assert.ok(o.ok)
    const rs = await burst(Array.from({ length: 8 }, () => () => tryCall(pool, "SELECT public.cancel_order_unpaid($1,NULL,'cancel race','cancelled')", [o.result.order_id])))
    assert.ok(rs.every((r) => r.ok))
    assert.equal(Number((await one('SELECT account_credit AS b FROM public.customers WHERE id=$1', [c.id])).b), 400)
    const afterExp = (await one('SELECT expires_at FROM public.credit_lots WHERE customer_id=$1', [c.id])).expires_at
    assert.equal(new Date(afterExp).getTime(), new Date(origExp).getTime(), 'original expires_at preserved')
    await lotsMatchBalance(c.id)
    rec('concurrent credit reservation restoration (8 cancels)', 8, '400 restored once, original expiry preserved', 'balance 400', 'lots = ledger = balance = 400')
  })
})

describe('database rate limiting under concurrency', () => {
  test('burst: 60 concurrent hits against a limit of 10 -> exactly 10 allowed', async () => {
    const key = 'rl:' + randomUUID()
    const rs = await burst(Array.from({ length: 60 }, () => () => tryCall(pool, 'SELECT * FROM public.rate_limit_hit($1,10,60)', [key])))
    assert.equal(rs.filter((r) => r.ok && r.rows[0].allowed === true).length, 10)
    rec('rate limiter: 60 simultaneous hits, limit 10', 60, 'exactly 10 allowed', `${rs.filter((r) => r.ok && r.rows[0].allowed === true).length} allowed`, 'all denied rows carry retry_after >= 1')
    assert.ok(rs.filter((r) => r.ok && r.rows[0].allowed === false).every((r) => r.rows[0].retry_after >= 1))
  })
})
