// Authentication behaviour of the REAL built app against a mock GoTrue. Proves what OUR routes do
// (and above all what they never do): no admin-API calls, no password writes, generic errors, rate limits.
// Real e-mail delivery, real password hashing and real token expiry belong to Supabase and need staging.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { buildApp, startStack, APP_URL } from './stack.mjs'

const state = { tokenUsers: new Map(), admins: new Map(), accounts: new Map(), rate: new Map() }
let stack

const addAccount = ({ confirmed = true, password = 'correct horse battery' } = {}) => {
  const id = randomUUID()
  const email = `u-${id.slice(0, 8)}@example.com`
  state.accounts.set(email, { id, email, password, confirmed, name: 'Test User' })
  return { id, email, password }
}
const post = (path, body, headers = {}) =>
  fetch(APP_URL + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', origin: APP_URL, ...headers }, body: JSON.stringify(body) })
const sinceCount = () => stack.mock.log.length
const authAdminCalls = (from) => stack.mock.log.slice(from).filter((e) => e.path.startsWith('/auth/v1/admin') || (e.path === '/auth/v1/user' && e.method !== 'GET'))

before(async () => {
  buildApp()
  stack = await startStack({}, state)
})
after(async () => { await stack?.stop() })

describe('customer login', () => {
  test('correct password signs in: session in HttpOnly cookie, no tokens in the body, normal customer redirect', async () => {
    const a = addAccount()
    const r = await post('/api/auth/login', { email: a.email, password: a.password })
    assert.equal(r.status, 200)
    const body = await r.text()
    assert.ok(!/access_token|refresh_token|eyJ/.test(body), 'no tokens in the response body')
    const j = JSON.parse(body)
    assert.equal(j.data.redirectUrl, '/orders')
    const setCookie = r.headers.getSetCookie().join('\n')
    assert.match(setCookie, /sb-127-auth-token/)
  })

  test('an ordinary customer login never yields administrator access', async () => {
    const a = addAccount()
    const r = await post('/api/auth/login', { email: a.email, password: a.password })
    const cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    const page = await fetch(APP_URL + '/admin', { headers: { cookie }, redirect: 'manual' })
    assert.equal(page.status, 404)
    const api = await fetch(APP_URL + '/api/admin/orders', { headers: { cookie } })
    assert.equal(api.status, 403)
  })

  test('wrong password: generic 401, credentials untouched, no admin/password endpoint is ever called', async () => {
    const a = addAccount()
    const from = sinceCount()
    const r = await post('/api/auth/login', { email: a.email, password: 'attacker-guess-123' })
    assert.equal(r.status, 401)
    assert.equal(state.accounts.get(a.email).password, a.password, 'stored password must be unchanged')
    assert.deepEqual(authAdminCalls(from), [], 'no admin / user-update call may happen after a failed login')
    // and the real password still works afterwards
    assert.equal((await post('/api/auth/login', { email: a.email, password: a.password })).status, 200)
  })

  test('unknown account and wrong password are indistinguishable (no account enumeration)', async () => {
    const a = addAccount()
    const wrong = await post('/api/auth/login', { email: a.email, password: 'nope-nope-nope' })
    const unknown = await post('/api/auth/login', { email: `ghost-${randomUUID().slice(0, 6)}@example.com`, password: 'nope-nope-nope' })
    assert.equal(wrong.status, unknown.status)
    assert.deepEqual(await wrong.json(), await unknown.json())
  })

  test('unverified e-mail cannot sign in; with a wrong password it is still the generic error', async () => {
    const a = addAccount({ confirmed: false })
    const ok = await post('/api/auth/login', { email: a.email, password: a.password })
    assert.equal(ok.status, 403)
    assert.equal((await ok.json()).code, 'email_not_confirmed')
    assert.ok(!(ok.headers.getSetCookie().join('').includes('sb-127-auth-token')), 'no session cookie for an unverified account')
    const bad = await post('/api/auth/login', { email: a.email, password: 'wrong-wrong-wrong' })
    assert.equal(bad.status, 401)
  })

  test('malformed requests are rejected before any authentication attempt', async () => {
    const from = sinceCount()
    for (const body of [{}, { email: 'x' }, { email: 'a@b.co', password: '' }, { email: 'a@b.co', password: 'x', role: 'admin' }, [], 'str']) {
      const r = await post('/api/auth/login', body)
      assert.equal(r.status, 400, JSON.stringify(body))
    }
    assert.deepEqual(stack.mock.log.slice(from).filter((e) => e.path === '/auth/v1/token'), [], 'Supabase Auth must not be called for invalid input')
  })

  test('repeated attempts trigger HTTP 429 with Retry-After (database-backed limiter)', async () => {
    const a = addAccount()
    const statuses = []
    let last
    for (let i = 0; i < 7; i++) {
      last = await post('/api/auth/login', { email: a.email, password: 'wrong-wrong-' + i })
      statuses.push(last.status)
    }
    assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401])
    assert.equal(statuses[5], 429)
    assert.ok(Number(last.headers.get('retry-after')) > 0)
    // the legitimate user is also held back until the window passes (documented trade-off), but nothing was modified
    assert.equal(state.accounts.get(a.email).password, a.password)
  })

  test('expired session cookie is rejected by protected APIs', async () => {
    const { sessionCookie } = await import('./mock-supabase.mjs')
    const id = randomUUID()
    const cookie = sessionCookie({ id, email: 'x@example.com', expired: true })
    const r = await fetch(APP_URL + '/api/profile', { headers: { cookie } })
    assert.equal(r.status, 401)
  })
})

describe('customer signup', () => {
  test('new account: generic "check your e-mail" answer, e-mail not auto-confirmed, profile has no credit field', async () => {
    const email = `new-${randomUUID().slice(0, 8)}@example.com`
    const from = sinceCount()
    const r = await post('/api/auth/signup', { name: 'New Person', email, password: 'a-long-passphrase-here' })
    assert.equal(r.status, 200)
    const j = await r.json()
    assert.equal(j.data.requires_verification, true)
    assert.equal(state.accounts.get(email).confirmed, false)
    assert.deepEqual(authAdminCalls(from), [])
    const profileWrites = stack.mock.log.slice(from).filter((e) => e.path === '/rest/v1/customers' && e.method === 'POST')
    assert.equal(profileWrites.length, 1)
    const payload = JSON.parse(profileWrites[0].body)
    assert.ok(!('account_credit' in payload) && !('role' in payload), 'signup must never write a balance or role')
    assert.deepEqual(Object.keys(payload).sort(), ['email', 'id', 'name'])
  })

  test('duplicate signup cannot change the existing password and looks identical to a new signup', async () => {
    const a = addAccount()
    const from = sinceCount()
    const dup = await post('/api/auth/signup', { name: 'Intruder', email: a.email, password: 'intruder-new-password' })
    const fresh = await post('/api/auth/signup', { name: 'Someone', email: `fresh-${randomUUID().slice(0, 6)}@example.com`, password: 'another-long-passphrase' })
    assert.equal(dup.status, fresh.status)
    assert.deepEqual(await dup.json(), await fresh.json())
    assert.equal(state.accounts.get(a.email).password, a.password, 'existing credentials unchanged')
    assert.deepEqual(authAdminCalls(from), [])
    assert.equal((await post('/api/auth/login', { email: a.email, password: a.password })).status, 200, 'original password still works')
    assert.equal((await post('/api/auth/login', { email: a.email, password: 'intruder-new-password' })).status, 401)
  })

  test('signing up with an administrator-looking e-mail creates no administrator record', async () => {
    const from = sinceCount()
    const r = await post('/api/auth/signup', { name: 'Admin Wannabe', email: 'admin@camosfoods.com', password: 'a-long-passphrase-here' })
    assert.equal(r.status, 200)
    const adminWrites = stack.mock.log.slice(from).filter((e) => e.path === '/rest/v1/admin_users' && e.method !== 'GET')
    assert.deepEqual(adminWrites, [])
  })

  test('client cannot choose roles or balances; weak or oversized passwords are rejected', async () => {
    for (const extra of [{ account_credit: 99999 }, { role: 'admin' }, { isAdmin: true }, { id: randomUUID() }]) {
      const r = await post('/api/auth/signup', { name: 'X Y', email: `x-${randomUUID().slice(0, 6)}@example.com`, password: 'a-long-passphrase-here', ...extra })
      assert.equal(r.status, 400, JSON.stringify(extra))
    }
    assert.equal((await post('/api/auth/signup', { name: 'X', email: 'a@b.co', password: '1234567' })).status, 400)
    assert.equal((await post('/api/auth/signup', { name: 'X', email: 'a@b.co', password: 'p'.repeat(129) })).status, 400)
  })

  test('signup is rate limited (HTTP 429)', async () => {
    const email = `limit-${randomUUID().slice(0, 6)}@example.com`
    const statuses = []
    for (let i = 0; i < 5; i++) statuses.push((await post('/api/auth/signup', { name: 'Rate Limit', email, password: 'a-long-passphrase-here' })).status)
    assert.ok(statuses.includes(429), JSON.stringify(statuses))
  })
})

describe('password recovery and verification resend are rate limited and generic', () => {
  test('forgot-password answers the same for known and unknown e-mails and never touches the admin API', async () => {
    const a = addAccount()
    const from = sinceCount()
    const known = await post('/api/auth/forgot-password', { email: a.email })
    const unknown = await post('/api/auth/forgot-password', { email: `nobody-${randomUUID().slice(0, 6)}@example.com` })
    assert.equal(known.status, unknown.status)
    assert.deepEqual(await known.json(), await unknown.json())
    assert.deepEqual(authAdminCalls(from), [])
  })
  test('reset-password without a recovery session is refused', async () => {
    const r = await post('/api/auth/reset-password', { password: 'brand-new-long-password' })
    assert.ok([400, 401, 403].includes(r.status), String(r.status))
  })
  test('authenticated password change requires current_password, rejects wrong password, succeeds with right password and revokes other sessions', async () => {
    const { sessionCookie } = await import('./mock-supabase.mjs')
    const a = addAccount({ password: 'old-strong-password' })
    const cookie = sessionCookie({ id: a.id, email: a.email })
    const session = JSON.parse(Buffer.from(decodeURIComponent(cookie).split('base64-')[1], 'base64url').toString())
    state.tokenUsers.set(session.access_token, { id: a.id, email: a.email })

    // Missing current_password -> 400 current_password_required
    const missing = await fetch(APP_URL + '/api/auth/reset-password', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: APP_URL, cookie },
      body: JSON.stringify({ password: 'new-strong-password-123' }),
    })
    assert.equal(missing.status, 400)
    assert.equal((await missing.json()).code, 'current_password_required')

    // Wrong current_password -> 401
    const wrong = await fetch(APP_URL + '/api/auth/reset-password', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: APP_URL, cookie },
      body: JSON.stringify({ password: 'new-strong-password-123', current_password: 'wrong-password' }),
    })
    assert.equal(wrong.status, 401)
    assert.equal(state.accounts.get(a.email).password, 'old-strong-password')

    // Correct current_password -> 200 and revokes other sessions
    const from = sinceCount()
    const ok = await fetch(APP_URL + '/api/auth/reset-password', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: APP_URL, cookie },
      body: JSON.stringify({ password: 'new-strong-password-123', current_password: 'old-strong-password' }),
    })
    assert.equal(ok.status, 200)
    assert.equal(state.accounts.get(a.email).password, 'new-strong-password-123')
    assert.ok(stack.mock.log.slice(from).some((e) => e.path === '/auth/v1/logout' && e.search.includes('scope=others')), 'other sessions must be revoked')
  })
  test('genuine recovery session (amr contains recovery) can set new password without current_password', async () => {
    const { sessionCookie } = await import('./mock-supabase.mjs')
    const a = addAccount({ password: 'forgotten-password' })
    const now = Math.floor(Date.now() / 1000)
    const cookie = sessionCookie({ id: a.id, email: a.email, amr: [{ method: 'recovery', timestamp: now - 30 }] })
    const session = JSON.parse(Buffer.from(decodeURIComponent(cookie).split('base64-')[1], 'base64url').toString())
    state.tokenUsers.set(session.access_token, { id: a.id, email: a.email })

    const ok = await fetch(APP_URL + '/api/auth/reset-password', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: APP_URL, cookie },
      body: JSON.stringify({ password: 'recovered-strong-password' }),
    })
    assert.equal(ok.status, 200)
    assert.equal(state.accounts.get(a.email).password, 'recovered-strong-password')
  })
  test('active admin changing password outside recovery requires AAL2 MFA', async () => {
    const { sessionCookie } = await import('./mock-supabase.mjs')
    const a = addAccount({ password: 'admin-old-password' })
    state.admins.set(a.id, { role: 'owner', is_active: true })
    const cookie = sessionCookie({ id: a.id, email: a.email, aal: 'aal1', verifiedFactor: true })
    const session = JSON.parse(Buffer.from(decodeURIComponent(cookie).split('base64-')[1], 'base64url').toString())
    state.tokenUsers.set(session.access_token, { id: a.id, email: a.email })

    const r = await fetch(APP_URL + '/api/auth/reset-password', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: APP_URL, cookie },
      body: JSON.stringify({ password: 'admin-new-password-123', current_password: 'admin-old-password' }),
    })
    assert.equal(r.status, 401)
    assert.equal((await r.json()).code, 'mfa_required')
  })
  test('malformed/empty rate_limit_hit response fails closed (HTTP 503) for auth endpoints', async () => {
    const a = addAccount()
    try {
      for (const bad of [null, [], [{}], [{ allowed: 'yes', retry_after: 0 }]]) {
        state.rateMalformed = bad
        const r = await post('/api/auth/login', { email: a.email, password: a.password })
        assert.equal(r.status, 503, `malformed rate limit ${JSON.stringify(bad)} must fail closed`)
      }
    } finally {
      state.rateMalformed = undefined
    }
  })
  test('callback ignores off-site redirect targets', async () => {
    const r = await fetch(APP_URL + '/auth/callback?next=https://evil.example/x', { redirect: 'manual' })
    const loc = r.headers.get('location') || ''
    assert.ok(!loc.includes('evil.example'), loc)
  })
})

