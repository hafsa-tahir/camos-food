// Payment + checkout route behaviour against the built app and the local mock (orders, Storage, PostgREST).
// Proves what OUR routes do: ownership checks, file validation, no fake success, no cart-clearing signals on
// failure, no Stripe involvement for COD/JazzCash, strict request validation. Real Storage/bucket policy is NOT
// exercised here (see security/SECURITY_TEST_REPORT.md "not verified").
import { test, describe, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { buildApp, startStack, APP_URL } from './stack.mjs'
import { sessionCookie } from './mock-supabase.mjs'

const state = { tokenUsers: new Map(), admins: new Map(), accounts: new Map(), rate: new Map(), orders: new Map(), proofs: [], objects: new Set() }
let stack

const mkCustomer = () => {
  const id = randomUUID()
  const email = `p-${id.slice(0, 6)}@example.com`
  const cookie = sessionCookie({ id, email })
  const session = JSON.parse(Buffer.from(decodeURIComponent(cookie).split('base64-')[1], 'base64url').toString())
  state.tokenUsers.set(session.access_token, { id, email })
  return { id, email, cookie }
}
const mkOrder = (customer, method = 'jazzcash', payment_status = 'pending') => {
  const id = randomUUID()
  state.orders.set(id, { id, customer_id: customer.id, payment_method: method, payment_status })
  return id
}
const PNG = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2048, 7)])
const JPG = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2048, 7)])
const WEBP = () => Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 8, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(2048, 7)])
const upload = (orderId, cookie, bytes, { name = 'shot.png', type = 'image/png', field = 'proof' } = {}) => {
  const form = new FormData()
  if (bytes) form.set(field, new Blob([bytes], { type }), name)
  return fetch(`${APP_URL}/api/orders/${orderId}/payment-proof`, { method: 'POST', headers: { origin: APP_URL, ...(cookie ? { cookie } : {}) }, body: form })
}
const logFrom = (n) => stack.mock.log.slice(n)
const storageWrites = (n) => logFrom(n).filter((e) => e.path.startsWith('/storage/v1/object/payment-proofs/') && e.method !== 'GET')
const rpcCalls = (n, name) => logFrom(n).filter((e) => e.path === `/rest/v1/rpc/${name}`)

before(async () => {
  buildApp()
  stack = await startStack({}, state) // Stripe deliberately NOT configured
})
after(async () => { await stack?.stop() })
beforeEach(() => { state.failStorage = false; state.failProofInsert = false; state.proofRpcError = null; state.rpcError = null; state.orderTotal = 1000; state.proofs.length = 0; state.objects.clear() })

describe('JazzCash payment proof upload', () => {
  test('anonymous upload is refused', async () => {
    const c = mkCustomer()
    assert.equal((await upload(mkOrder(c), null, PNG())).status, 401)
  })

  test('valid PNG / JPEG / WebP are stored privately, linked to THIS customer and THIS order, then the order moves to proof_submitted', async () => {
    for (const [bytes, name, type] of [[PNG(), 's.png', 'image/png'], [JPG(), 's.jpg', 'image/jpeg'], [WEBP(), 's.webp', 'image/webp']]) {
      const c = mkCustomer()
      const orderId = mkOrder(c)
      const from = stack.mock.log.length
      const r = await upload(orderId, c.cookie, bytes, { name, type })
      assert.equal(r.status, 200, name)
      const body = await r.json()
      assert.equal(body.data.payment_status, 'proof_submitted')
      assert.ok(!JSON.stringify(body).includes('http'), 'response contains no public URL')
      const writes = storageWrites(from)
      assert.equal(writes.length, 1)
      const path = decodeURIComponent(writes[0].path.replace('/storage/v1/object/payment-proofs/', ''))
      assert.ok(path.startsWith(`${c.id}/${orderId}/`), `path is scoped to customer/order: ${path}`)
      assert.ok(!path.includes(name), 'object name is unpredictable, not the client file name')
      assert.match(path, /\/[0-9a-f-]{36}\.(png|jpg|webp)$/)
      assert.equal(state.proofs.at(-1).customer_id, c.id)
      assert.equal(state.proofs.at(-1).order_id, orderId)
      assert.equal(state.proofs.at(-1).size_bytes, bytes.length)
      assert.equal(rpcCalls(from, 'register_payment_proof').length, 1)
    }
  })

  test("another customer's order, unknown order and non-JazzCash orders are rejected before anything is stored", async () => {
    const owner = mkCustomer(); const attacker = mkCustomer()
    const from = stack.mock.log.length
    assert.equal((await upload(mkOrder(owner), attacker.cookie, PNG())).status, 404, 'cross-customer')
    assert.equal((await upload(randomUUID(), attacker.cookie, PNG())).status, 404, 'unknown')
    assert.equal((await upload('not-a-uuid', attacker.cookie, PNG())).status, 404, 'malformed id')
    assert.equal((await upload(mkOrder(owner, 'cod'), owner.cookie, PNG())).status, 409, 'COD order')
    assert.equal((await upload(mkOrder(owner, 'jazzcash', 'verified'), owner.cookie, PNG())).status, 409, 'already verified')
    assert.equal(storageWrites(from).length, 0)
    assert.equal(state.proofs.length, 0)
  })

  test('unsupported or disguised files are rejected: text, SVG, HTML, PDF, GIF, wrong magic bytes under an image extension/type', async () => {
    const c = mkCustomer()
    const from = stack.mock.log.length
    const cases = [
      ['hello world'.repeat(200), 'x.png', 'image/png'],
      ['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'x.svg', 'image/svg+xml'],
      ['<html><script>alert(1)</script></html>', 'x.png', 'image/png'],
      [Buffer.concat([Buffer.from('%PDF-1.7'), Buffer.alloc(900)]), 'x.png', 'image/png'],
      [Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(900)]), 'x.gif', 'image/gif'],
    ]
    for (const [bytes, name, type] of cases) {
      const r = await upload(mkOrder(c), c.cookie, Buffer.from(bytes), { name, type })
      assert.equal(r.status, 415, name + ' ' + type)
    }
    assert.equal(storageWrites(from).length, 0)
  })

  test('empty file, missing file field, and oversized file (> 5 MB) are rejected', async () => {
    const c = mkCustomer()
    const o = mkOrder(c)
    assert.equal((await upload(o, c.cookie, Buffer.alloc(0))).status, 400)
    assert.equal((await upload(o, c.cookie, null)).status, 400)
    assert.equal((await upload(o, c.cookie, Buffer.concat([PNG(), Buffer.alloc(5 * 1024 * 1024 + 10)]))).status, 413)
    assert.equal(state.proofs.length, 0)
  })

  test('storage failure -> error (no fake success), nothing recorded, order state untouched', async () => {
    const c = mkCustomer(); const o = mkOrder(c)
    state.failStorage = true
    const from = stack.mock.log.length
    const r = await upload(o, c.cookie, PNG())
    assert.equal(r.status, 502)
    assert.ok(!/received|submitted/i.test((await r.json()).error || ''))
    assert.equal(state.proofs.length, 0)
    assert.equal(rpcCalls(from, 'register_payment_proof').length, 0, 'payment must not move to proof_submitted')
  })

  test('database failure or atomic max-proof rejection after storing -> stored object is deleted and error is returned', async () => {
    const c = mkCustomer(); const o = mkOrder(c)
    state.failProofInsert = true
    const from = stack.mock.log.length
    const r = await upload(o, c.cookie, PNG())
    assert.ok(r.status >= 500, String(r.status))
    assert.equal(state.objects.size, 0, 'orphan file cleaned up on DB error')
    assert.ok(logFrom(from).some((e) => e.method === 'DELETE' && e.path === '/storage/v1/object/payment-proofs'))

    // Concurrent max-proof rejection from register_payment_proof -> 409 + compensating Storage cleanup
    state.failProofInsert = false
    state.proofRpcError = 'ERR:max_proofs_exceeded'
    const from2 = stack.mock.log.length
    const r2 = await upload(o, c.cookie, PNG())
    assert.equal(r2.status, 409)
    assert.equal(state.objects.size, 0, 'orphan file cleaned up when atomic max_proofs_exceeded fires')
    assert.ok(logFrom(from2).some((e) => e.method === 'DELETE' && e.path === '/storage/v1/object/payment-proofs'))
  })

  test('uploading is rate limited (429)', async () => {
    const c = mkCustomer(); const o = mkOrder(c)
    const codes = []
    for (let i = 0; i < 12; i++) codes.push((await upload(o, c.cookie, PNG())).status)
    assert.ok(codes.includes(429), JSON.stringify(codes))
  })

  test('a screenshot never verifies payment: the route has no way to change payment_status except proof_submitted', async () => {
    const c = mkCustomer(); const o = mkOrder(c)
    const from = stack.mock.log.length
    await upload(o, c.cookie, PNG())
    assert.deepEqual(logFrom(from).filter((e) => e.path.includes('settle_order_payment')), [])
    assert.deepEqual(logFrom(from).filter((e) => e.method === 'PATCH' && e.path === '/rest/v1/orders'), [])
  })
})

describe('checkout request handling (/api/orders)', () => {
  const base = (over = {}) => ({
    items: [{ food_item_id: 'camos-chicken-pulao', quantity: 2 }],
    payment_method: 'cod', delivery_address: 'House 1, Street 2, Lahore', idempotency_key: randomUUID(), ...over,
  })
  const order = (cookie, body) => fetch(APP_URL + '/api/orders', { method: 'POST', headers: { 'content-type': 'application/json', origin: APP_URL, cookie }, body: JSON.stringify(body) })

  test('Cash on Delivery: creates the order through the database function with ONLY {key, qty} per line, no price/total, server-owned reward config; no card checkout', async () => {
    const c = mkCustomer()
    const from = stack.mock.log.length
    const r = await order(c.cookie, base())
    assert.equal(r.status, 200)
    const j = (await r.json()).data
    assert.equal(j.checkout_url, null, 'no Stripe session for COD')
    assert.equal(j.requires_proof, false)
    assert.equal(j.payment_status, 'pending', 'COD is not paid at order time')
    const rpc = JSON.parse(rpcCalls(from, 'create_order_secure')[0].body)
    assert.deepEqual(rpc.p_items, [{ key: 'camos-chicken-pulao', qty: 2 }])
    assert.equal(rpc.p_payment_method, 'cod')
    assert.deepEqual(rpc.p_config, { friend_percent: 10, owner_reward_percent: 20 })
    assert.ok(!/price|total|subtotal/.test(JSON.stringify(rpc.p_items)))
  })

  test('JazzCash: needs a reference; normalised; tells the client a proof is required; still unpaid', async () => {
    const c = mkCustomer()
    assert.equal((await order(c.cookie, base({ payment_method: 'jazzcash' }))).status, 400)
    assert.equal((await order(c.cookie, base({ payment_method: 'jazzcash', jazzcash_reference: 'ab' }))).status, 400)
    const from = stack.mock.log.length
    const r = await order(c.cookie, base({ payment_method: 'jazzcash', jazzcash_reference: ' t123-abc456 ' }))
    assert.equal(r.status, 200)
    const j = (await r.json()).data
    assert.equal(j.requires_proof, true)
    assert.equal(j.checkout_url, null)
    assert.equal(j.payment_status, 'pending')
    const rpc = JSON.parse(rpcCalls(from, 'create_order_secure')[0].body)
    assert.equal(rpc.p_payment_reference, 'T123-ABC456')
  })

  test('Stripe chosen while Stripe is NOT configured -> 503, no order is created', async () => {
    const c = mkCustomer()
    const from = stack.mock.log.length
    const r = await order(c.cookie, base({ payment_method: 'stripe' }))
    assert.equal(r.status, 503)
    assert.equal(rpcCalls(from, 'create_order_secure').length, 0)
  })

  test('invalid carts and client-controlled money are rejected before the database is called', async () => {
    const c = mkCustomer()
    const from = stack.mock.log.length
    const bad = [
      base({ items: [] }),
      base({ items: [{ food_item_id: 'x', quantity: 0 }] }),
      base({ items: [{ food_item_id: 'x', quantity: -3 }] }),
      base({ items: [{ food_item_id: 'x', quantity: 21 }] }),
      base({ items: [{ food_item_id: 'x', quantity: 1.5 }] }),
      base({ items: [{ food_item_id: 'x', quantity: 1, price: 1 }] }),
      base({ items: Array.from({ length: 31 }, (_, i) => ({ food_item_id: 'item-' + i, quantity: 1 })) }),
      base({ items: [{ food_item_id: 'a', quantity: 1 }, { food_item_id: 'a', quantity: 2 }] }),
      base({ items: [{ food_item_id: "x'; drop table orders;--", quantity: 1 }] }),
      { ...base(), total: 1 }, { ...base(), subtotal: 1 }, { ...base(), discount_amount: 999 },
      base({ payment_method: 'bitcoin' }), base({ delivery_address: 'a' }), base({ idempotency_key: 'short' }),
      base({ reward_credit_used: -5 }), base({ coupon_code: 'x' }), base({ deal_id: 'not-a-uuid' }),
    ]
    for (const body of bad) assert.equal((await order(c.cookie, body)).status, 400, JSON.stringify(body).slice(0, 90))
    assert.equal(rpcCalls(from, 'create_order_secure').length, 0, 'no database call for invalid input')
  })

  test('database business errors are mapped to safe 4xx messages (idempotency conflict -> 409) with no internals', async () => {
    const c = mkCustomer()
    state.rpcError = 'ERR:idempotency_conflict'
    const r = await order(c.cookie, base())
    assert.equal(r.status, 409)
    const text = JSON.stringify(await r.json())
    assert.ok(!/ERR:|P0001|public\.|supabase/i.test(text), text)
  })

  test('unexpected database failure -> generic 5xx, no leak, no success', async () => {
    const c = mkCustomer()
    state.rpcError = 'relation "secret_table" does not exist'
    const r = await order(c.cookie, base())
    assert.ok(r.status >= 500)
    const text = JSON.stringify(await r.json())
    assert.ok(!/secret_table|relation/.test(text), text)
  })

  test('checkout is rate limited (429) per customer', async () => {
    const c = mkCustomer()
    const codes = []
    for (let i = 0; i < 8; i++) codes.push((await order(c.cookie, base({ idempotency_key: randomUUID() }))).status)
    assert.ok(codes.includes(429), JSON.stringify(codes))
  })

  test('coupon validation rejects owner self-redemption with the exact approved message', async () => {
    const owner = mkCustomer()
    state.coupons = new Map([['CAMO-OWN999', { id: randomUUID(), code: 'CAMO-OWN999', owner_id: owner.id, is_active: true, times_used: 0, max_uses: 1 }]])
    const r = await fetch(APP_URL + '/api/coupons/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: APP_URL, cookie: owner.cookie },
      body: JSON.stringify({ code: 'CAMO-OWN999', items: [{ food_item_id: 'camos-chicken-pulao', quantity: 1 }] }),
    })
    assert.equal(r.status, 400)
    const j = await r.json()
    assert.equal(j.error, 'You cannot use your own referral coupon. Share it with a friend to earn rewards.')
  })
})

