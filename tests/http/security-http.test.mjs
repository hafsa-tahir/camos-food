// HTTP-level security tests against the REAL built application (`next start`) with a local mock of
// Supabase Auth/PostgREST. They cover authorization behaviour of pages and APIs for each identity,
// CSRF/origin handling, headers, legacy credential rejection and Stripe webhook signature checks.
//
// NOT covered here (needs a real Supabase project): real JWT signing, real TOTP enrolment/verification,
// real email delivery.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import Stripe from 'stripe'
import { buildApp, startStack, APP_URL } from './stack.mjs'
import { makeJwt, sessionCookie } from './mock-supabase.mjs'

const WEBHOOK_SECRET = 'whsec_test_' + 'a'.repeat(24)
const state = { tokenUsers: new Map(), admins: new Map() }
let stack

const mkUser = (opts = {}) => {
  const id = randomUUID()
  const email = `${opts.label || 'user'}-${id.slice(0, 6)}@example.com`
  const cookie = sessionCookie({ id, email, aal: opts.aal, verifiedFactor: opts.verifiedFactor, expired: opts.expired })
  const token = decodeURIComponent(cookie).split('base64-')[1]
  const session = JSON.parse(Buffer.from(token, 'base64url').toString())
  state.tokenUsers.set(session.access_token, { id, email, expired: !!opts.expired })
  if (opts.admin) state.admins.set(id, { role: opts.admin.role || 'owner', is_active: opts.admin.active !== false })
  return { id, email, cookie }
}

const get = (path, cookie, headers = {}) =>
  fetch(APP_URL + path, { redirect: 'manual', headers: { ...(cookie ? { cookie } : {}), ...headers } })
const send = (method, path, { cookie, headers = {}, body } = {}) =>
  fetch(APP_URL + path, {
    method, redirect: 'manual',
    headers: { 'content-type': 'application/json', origin: APP_URL, ...(cookie ? { cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

function adminRoutes() {
  const root = new URL('../../src/app/api/admin', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
  const out = []
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full, `${rel}/${name}`)
      else if (name === 'route.ts') {
        const src = readFileSync(full, 'utf8')
        const methods = [...src.matchAll(/export\s+async\s+function\s+(GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1])
        out.push({ path: `/api/admin${rel}`.replace(/\[id\]/g, randomUUID()), methods })
      }
    }
  }
  walk(root, '')
  return out
}

before(async () => {
  buildApp({ STRIPE_SECRET_KEY: 'sk_test_' + 'b'.repeat(24), STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET })
  stack = await startStack({ STRIPE_SECRET_KEY: 'sk_test_' + 'b'.repeat(24), STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET }, state)
})
after(async () => { await stack?.stop() })

describe('/admin page authorization (server-side, before any admin markup is rendered)', () => {
  test('anonymous visitor is redirected to sign-in and receives no admin HTML', async () => {
    const r = await get('/admin')
    assert.equal(r.status, 307)
    assert.match(r.headers.get('location'), /\/login\?next=\/admin$/)
    const body = await r.text()
    assert.ok(!/Live Orders|Menu Products|Subscribers/i.test(body))
    assert.match(r.headers.get('cache-control') || '', /no-store/)
  })

  test('ordinary customer gets 404, never admin content', async () => {
    const u = mkUser({ label: 'customer' })
    const r = await get('/admin', u.cookie)
    assert.equal(r.status, 404)
    assert.ok(!/Live Orders|Menu Products|Subscribers/i.test(await r.text()))
  })

  test('customer cannot reach admin through nested admin paths either', async () => {
    const u = mkUser({ label: 'customer' })
    for (const p of ['/admin/anything', '/admin/orders']) {
      const r = await get(p, u.cookie)
      assert.notEqual(r.status, 200, p)
    }
  })

  test('suspended administrator (is_active=false) is denied', async () => {
    const u = mkUser({ label: 'suspended', aal: 'aal2', verifiedFactor: true, admin: { active: false } })
    assert.equal((await get('/admin', u.cookie)).status, 404)
  })

  test('revoked administrator (row removed) is denied on the very next request', async () => {
    const u = mkUser({ label: 'revoked', aal: 'aal2', verifiedFactor: true, admin: { role: 'owner' } })
    assert.equal((await get('/admin', u.cookie)).status, 200)
    state.admins.delete(u.id)
    assert.equal((await get('/admin', u.cookie)).status, 404)
    assert.equal((await get('/api/admin/orders', u.cookie)).status, 403)
  })

  test('expired session is treated as anonymous', async () => {
    const u = mkUser({ label: 'expired', aal: 'aal2', verifiedFactor: true, admin: { role: 'owner' }, expired: true })
    const r = await get('/admin', u.cookie)
    assert.equal(r.status, 307)
    assert.match(r.headers.get('location'), /\/login/)
  })

  test('admin without MFA enrolment is sent to enrolment, which renders (no redirect loop)', async () => {
    const u = mkUser({ label: 'nomfa', aal: 'aal1', verifiedFactor: false, admin: { role: 'owner' } })
    const r1 = await get('/admin', u.cookie)
    assert.equal(r1.status, 307)
    assert.match(r1.headers.get('location'), /\/admin-mfa$/)
    const r2 = await get('/admin-mfa', u.cookie)
    assert.equal(r2.status, 200, 'MFA page must render, not redirect back to /admin')
    assert.match(r2.headers.get('cache-control') || '', /no-store/)
  })

  test('admin with enrolled factor but only AAL1 must verify (no loop)', async () => {
    const u = mkUser({ label: 'aal1', aal: 'aal1', verifiedFactor: true, admin: { role: 'owner' } })
    const r1 = await get('/admin', u.cookie)
    assert.equal(r1.status, 307)
    assert.match(r1.headers.get('location'), /\/admin-mfa$/)
    assert.equal((await get('/admin-mfa', u.cookie)).status, 200)
  })

  test('/admin-mfa shows nothing to a customer, an anonymous visitor, or an admin already at AAL2', async () => {
    const c = mkUser({ label: 'cust2' })
    assert.equal((await get('/admin-mfa', c.cookie)).status, 404)
    const anon = await get('/admin-mfa')
    assert.equal(anon.status, 307)
    const ok = mkUser({ label: 'ok2', aal: 'aal2', verifiedFactor: true, admin: { role: 'owner' } })
    const r = await get('/admin-mfa', ok.cookie)
    assert.equal(r.status, 307)
    assert.match(r.headers.get('location'), /\/admin$/)
  })

  test('administrator at AAL2 is served the dashboard, uncached', async () => {
    const u = mkUser({ label: 'good', aal: 'aal2', verifiedFactor: true, admin: { role: 'owner' } })
    const r = await get('/admin', u.cookie)
    assert.equal(r.status, 200)
    assert.match(r.headers.get('cache-control') || '', /no-store/)
  })

  test('forged legacy credentials grant nothing (cookie / header / query)', async () => {
    for (const [cookie, headers] of [
      ['admin_key=letmein', {}], ['admin_key=true', {}], ['admin_session=1; admin_key=x', {}], [undefined, { 'x-admin-key': 'letmein' }],
    ]) {
      const page = await get('/admin', cookie, headers)
      assert.equal(page.status, 307)
      const api = await get('/api/admin/orders', cookie, headers)
      assert.equal(api.status, 401)
    }
    const r = await send('POST', '/api/auth/admin-login', { body: { password: 'anything' } })
    assert.equal(r.status, 410)
  })

  test('profile e-mail / user_metadata claims do not create admin rights (identity is the immutable user id)', async () => {
    // A customer whose e-mail equals a historical admin address and whose metadata says role=admin.
    const id = randomUUID()
    const cookie = sessionCookie({ id, email: 'admin@camosfoods.com' })
    const token = JSON.parse(Buffer.from(decodeURIComponent(cookie).split('base64-')[1], 'base64url').toString())
    token.user.user_metadata = { role: 'admin', isAdmin: true }
    state.tokenUsers.set(token.access_token, { id, email: 'admin@camosfoods.com' })
    const r = await get('/admin', cookie)
    assert.equal(r.status, 404)
    assert.equal((await get('/api/admin/orders', cookie)).status, 403)
  })
})

describe('every /api/admin/* endpoint and method (discovered from the source tree)', () => {
  const routes = adminRoutes()
  test('the discovery found the admin API surface', () => {
    assert.ok(routes.length >= 6, `only found ${routes.length} admin routes`)
    assert.ok(routes.every((r) => r.methods.length > 0))
  })

  test('anonymous -> 401 on every method, and NO database access happens before authorisation', async () => {
    const before = stack.mock.log.length
    for (const { path, methods } of routes) {
      for (const m of methods) {
        const r = await send(m, path, { body: m === 'GET' ? undefined : {} })
        assert.equal(r.status, 401, `${m} ${path}`)
        assert.match(r.headers.get('cache-control') || '', /no-store/, `${m} ${path} must be no-store`)
      }
    }
    const rest = stack.mock.log.slice(before).filter((e) => e.path.startsWith('/rest/'))
    assert.deepEqual(rest, [], 'anonymous admin requests must not reach the database')
  })

  test('customer -> 403 on every method', async () => {
    const u = mkUser({ label: 'cust3' })
    for (const { path, methods } of routes) for (const m of methods) {
      const r = await send(m, path, { cookie: u.cookie, body: m === 'GET' ? undefined : {} })
      assert.equal(r.status, 403, `${m} ${path}`)
    }
  })

  test('suspended admin -> 403, admin at AAL1 -> 401 mfa_required, on every method', async () => {
    const s = mkUser({ label: 'susp2', aal: 'aal2', verifiedFactor: true, admin: { active: false } })
    const a1 = mkUser({ label: 'aal1b', aal: 'aal1', verifiedFactor: true, admin: { role: 'owner' } })
    for (const { path, methods } of routes) for (const m of methods) {
      const rs = await send(m, path, { cookie: s.cookie, body: m === 'GET' ? undefined : {} })
      assert.equal(rs.status, 403, `suspended ${m} ${path}`)
      const r1 = await send(m, path, { cookie: a1.cookie, body: m === 'GET' ? undefined : {} })
      assert.equal(r1.status, 401, `aal1 ${m} ${path}`)
      assert.equal((await r1.json()).code, 'mfa_required')
    }
  })

  test('authorised admin (AAL2) passes the gate: no 401/403 on GET endpoints', async () => {
    const u = mkUser({ label: 'adm', aal: 'aal2', verifiedFactor: true, admin: { role: 'owner' } })
    for (const { path, methods } of routes) {
      if (!methods.includes('GET')) continue
      const r = await send('GET', path, { cookie: u.cookie })
      assert.ok(![401, 403].includes(r.status), `GET ${path} -> ${r.status}`)
    }
  })

  test('sensitive actions demand a fresh TOTP (step-up) even for an AAL2 admin whose last TOTP is stale', async () => {
    // The session JWT built above carries only a password amr entry, i.e. no recent TOTP.
    const u = mkUser({ label: 'stepup', aal: 'aal2', verifiedFactor: true, admin: { role: 'owner' } })
    const orderId = randomUUID()
    const r = await send('POST', `/api/admin/orders/${orderId}/payment`, { cookie: u.cookie, body: { action: 'request_refund', reason: 'testing step up' } })
    assert.equal(r.status, 401)
    assert.equal((await r.json()).code, 'step_up_required')
  })

  test('repeated unauthorized /admin API hits by one non-admin are throttled in admin_audit_logs (no log amplification)', async () => {
    const u = mkUser({ label: 'flooder' })
    const from = stack.mock.log.length
    for (let i = 0; i < 8; i++) {
      const r = await send('GET', '/api/admin/orders', { cookie: u.cookie })
      assert.equal(r.status, 403)
    }
    const audits = stack.mock.log.slice(from).filter((e) => e.path === '/rest/v1/admin_audit_logs' && e.method === 'POST')
    assert.equal(audits.length, 3, 'audit-log writes capped at 3 per 5-min window per user')
  })
})

describe('CSRF / origin, headers and public surface', () => {
  test('cross-origin state-changing API call is rejected before it reaches a handler', async () => {
    const u = mkUser({ label: 'victim' })
    for (const path of ['/api/orders', '/api/coupons', '/api/profile', '/api/auth/logout', '/api/admin/menu']) {
      const r = await send(path === '/api/profile' ? 'PATCH' : 'POST', path, { cookie: u.cookie, headers: { origin: 'https://evil.example' }, body: {} })
      assert.equal(r.status, 403, path)
      assert.match((await r.json()).error, /Cross-origin/)
    }
  })

  test('same-origin request is passed to the handler (which then authenticates)', async () => {
    const r = await send('POST', '/api/orders', { body: {} })
    assert.equal(r.status, 401)
  })

  test('requests with no Origin and a cross-site Referer are rejected too', async () => {
    const r = await fetch(APP_URL + '/api/orders', { method: 'POST', headers: { 'content-type': 'application/json', referer: 'https://evil.example/x' }, body: '{}' })
    assert.equal(r.status, 403)
  })

  test('security headers on pages and APIs; CSP is REPORT-ONLY (documented, not enforced)', async () => {
    for (const path of ['/', '/login', '/api/menu']) {
      const r = await get(path)
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff', path)
      assert.equal(r.headers.get('x-frame-options'), 'DENY', path)
      assert.ok(r.headers.get('referrer-policy'), path)
      assert.ok(r.headers.get('permissions-policy'), path)
      assert.ok(r.headers.get('strict-transport-security'), path)
      assert.ok(r.headers.get('content-security-policy-report-only'), path)
      assert.equal(r.headers.get('content-security-policy'), null, 'CSP must not be claimed as enforced')
      assert.equal(r.headers.get('x-powered-by'), null)
    }
  })

  test('public pages never link to the administrator area; sitemap and robots agree', async () => {
    for (const path of ['/', '/login', '/signup', '/menu', '/deals', '/cart']) {
      const r = await get(path)
      const html = await r.text()
      assert.ok(!/href=["']\/admin/i.test(html), `${path} exposes an admin link`)
      assert.ok(!/Admin Dashboard/i.test(html), `${path} mentions the admin dashboard`)
    }
    const sitemap = await (await get('/sitemap.xml')).text()
    assert.ok(!/\/admin/.test(sitemap))
    const robots = await (await get('/robots.txt')).text()
    assert.match(robots, /Disallow: \/admin/)
  })

  test('client bundles contain no privileged secret names or values', async () => {
    const root = new URL('../../.next/static', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
    const files = []
    const walk = (d) => { for (const n of readdirSync(d)) { const f = join(d, n); statSync(f).isDirectory() ? walk(f) : f.endsWith('.js') && files.push(f) } }
    walk(root)
    assert.ok(files.length > 0)
    const bad = ['SUPABASE_SERVICE_ROLE_KEY', 'test-service-key-not-real', 'STRIPE_WEBHOOK_SECRET', WEBHOOK_SECRET, 'ADMIN_SECRET_KEY', 'sk_test_bbbb']
    for (const f of files) {
      const s = readFileSync(f, 'utf8')
      for (const b of bad) assert.ok(!s.includes(b), `${b} found in ${f}`)
    }
  })
})

describe('Stripe webhook (signature checks, optional configuration)', () => {
  const stripe = new Stripe('sk_test_' + 'b'.repeat(24))
  const event = (type, id = 'evt_' + randomUUID().replace(/-/g, '')) => JSON.stringify({ id, object: 'event', type, data: { object: {} } })
  const sign = (payload, secret = WEBHOOK_SECRET) => stripe.webhooks.generateTestHeaderString({ payload, secret })
  const post = (payload, headers) => fetch(APP_URL + '/api/webhooks/stripe', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: payload })

  test('missing signature -> 400', async () => {
    assert.equal((await post(event('checkout.session.completed'), {})).status, 400)
  })
  test('invalid signature -> 400', async () => {
    const payload = event('checkout.session.completed')
    assert.equal((await post(payload, { 'stripe-signature': 't=1,v1=deadbeef' })).status, 400)
  })
  test('signature made with the WRONG secret -> 400', async () => {
    const payload = event('checkout.session.completed')
    assert.equal((await post(payload, { 'stripe-signature': sign(payload, 'whsec_wrong_' + 'c'.repeat(24)) })).status, 400)
  })
  test('tampered body (signature for a different payload) -> 400', async () => {
    const payload = event('checkout.session.completed')
    const sig = sign(payload)
    assert.equal((await post(payload.replace('completed', 'expired'), { 'stripe-signature': sig })).status, 400)
  })
  test('valid signature + irrelevant event type is acknowledged without side effects', async () => {
    const payload = event('customer.created')
    const r = await post(payload, { 'stripe-signature': sign(payload) })
    assert.equal(r.status, 200)
  })
  test('valid signature but checkout event WITHOUT order metadata is ignored, not settled', async () => {
    const payload = event('checkout.session.completed')
    const r = await post(payload, { 'stripe-signature': sign(payload) })
    assert.equal(r.status, 200)
    const settle = stack.mock.log.filter((e) => e.path.includes('settle_order_payment'))
    assert.deepEqual(settle, [])
  })
  test('DB failures during Stripe webhook (claim error, in_progress, order lookup failure, status update failure) return 5xx, never 200', async () => {
    const paidPayload = JSON.stringify({
      id: 'evt_dbfail_' + randomUUID().replace(/-/g, ''),
      object: 'event',
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_test_1', payment_status: 'paid', amount_total: 100000, currency: 'pkr', metadata: { order_id: randomUUID(), user_id: randomUUID() } } },
    })
    try {
      state.webhookClaimResult = 'error'
      assert.equal((await post(paidPayload, { 'stripe-signature': sign(paidPayload) })).status, 500)

      state.webhookClaimResult = 'in_progress'
      assert.equal((await post(paidPayload, { 'stripe-signature': sign(paidPayload) })).status, 503)

      state.webhookClaimResult = 'claimed'
      state.failOrderLookup = true
      assert.equal((await post(paidPayload, { 'stripe-signature': sign(paidPayload) })).status, 500, 'DB outage during order lookup must return 500, not invalid payment 200')

      state.failOrderLookup = false
      state.failWebhookUpdate = true
      const ignored = event('customer.created')
      assert.equal((await post(ignored, { 'stripe-signature': sign(ignored) })).status, 500, 'failed webhook_events update must not acknowledge 200')
    } finally {
      state.webhookClaimResult = undefined
      state.failOrderLookup = false
      state.failWebhookUpdate = false
    }
  })
})

describe('input hardening at the HTTP layer', () => {
  test('malformed / oversized / wrongly-typed auth requests are rejected with 4xx and no stack traces', async () => {
    for (const [path, body] of [
      ['/api/auth/login', { email: 'not-an-email', password: 'x' }],
      ['/api/auth/login', { email: 'a@b.co' }],
      ['/api/auth/login', { email: 'a@b.co', password: 'x'.repeat(5000) }],
      ['/api/auth/login', 'string-body'],
      ['/api/auth/signup', { email: 'a@b.co', password: 'short' }],
      ['/api/auth/signup', { email: 'a@b.co', password: 'longenoughpass', role: 'admin', account_credit: 99999 }],
    ]) {
      const r = await fetch(APP_URL + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: APP_URL }, body: JSON.stringify(body) })
      assert.ok(r.status >= 400 && r.status < 500, `${path} ${JSON.stringify(body).slice(0, 40)} -> ${r.status}`)
      const text = await r.text()
      assert.ok(!/at .*\.(js|ts):\d+/.test(text), 'no stack trace in error body')
    }
  })

  test('orders / coupon APIs require authentication', async () => {
    for (const [m, p] of [['POST', '/api/orders'], ['GET', '/api/orders'], ['GET', '/api/orders/mine'], ['POST', '/api/coupons'], ['POST', '/api/coupons/validate'], ['GET', '/api/coupons/mine'], ['GET', '/api/profile'], ['POST', `/api/orders/${randomUUID()}/payment-proof`]]) {
      const r = await send(m, p, { body: m === 'GET' ? undefined : {} })
      assert.equal(r.status, 401, `${m} ${p}`)
    }
  })
})

