// Minimal in-process stand-in for the parts of Supabase (GoTrue + PostgREST) that the Next.js server
// talks to for AUTHORIZATION decisions. It is a TEST DOUBLE: it proves how the application reacts to
// different identities (anonymous / customer / admin / suspended / expired / AAL1 / AAL2); it does
// not prove that real Supabase issues those identities. It listens on 127.0.0.1 only.
import { createServer } from 'node:http'

export const MOCK_PORT = 54399
export const MOCK_URL = `http://127.0.0.1:${MOCK_PORT}`
export const COOKIE_NAME = 'sb-127-auth-token' // @supabase/ssr: sb-<first hostname label>-auth-token

const b64url = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url')

export function makeJwt({ sub, aal = 'aal1', exp, amr }) {
  const payload = { sub, role: 'authenticated', aud: 'authenticated', aal, amr: amr || [{ method: 'password', timestamp: Math.floor(Date.now() / 1000) - 60 }], session_id: 'sess-' + sub, exp: exp ?? Math.floor(Date.now() / 1000) + 3600 }
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.${b64url('mocksignature')}`
}

/** Builds the cookie header value the browser would hold after signing in. */
export function sessionCookie({ id, email, aal = 'aal1', verifiedFactor = false, expired = false, amr }) {
  const exp = expired ? Math.floor(Date.now() / 1000) - 3600 : Math.floor(Date.now() / 1000) + 3600
  const access_token = makeJwt({ sub: id, aal, exp, amr })
  const session = {
    access_token, refresh_token: 'refresh-' + id, token_type: 'bearer', expires_in: 3600, expires_at: exp,
    user: {
      id, aud: 'authenticated', role: 'authenticated', email, app_metadata: { provider: 'email' }, user_metadata: {},
      created_at: '2026-01-01T00:00:00Z',
      factors: verifiedFactor ? [{ id: 'f1', factor_type: 'totp', status: 'verified', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }] : [],
    },
  }
  return `${COOKIE_NAME}=base64-${b64url(session)}`
}

export function startMockSupabase(state) {
  const log = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, MOCK_URL)
    const entry = { method: req.method, path: url.pathname, search: url.search }
    log.push(entry)
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(body === undefined ? '' : JSON.stringify(body))
    }
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      entry.body = raw
      const auth = (req.headers.authorization || '').replace(/^Bearer /, '')

      if (url.pathname === '/auth/v1/user') {
        const user = state.tokenUsers.get(auth)
        if (!user || user.expired) return send(401, { code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' })
        if (req.method === 'PUT') {
          const body = JSON.parse(raw || '{}')
          if (body.password && state.accounts?.has(user.email)) {
            state.accounts.get(user.email).password = body.password
          }
        }
        return send(200, { id: user.id, aud: 'authenticated', role: 'authenticated', email: user.email, app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' })
      }
      if (url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'password') {
        const { email, password } = JSON.parse(raw || '{}')
        const acct = state.accounts?.get(String(email).toLowerCase())
        if (!acct || acct.password !== password) return send(400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' })
        if (!acct.confirmed) return send(400, { code: 400, error_code: 'email_not_confirmed', msg: 'Email not confirmed' })
        const now = Math.floor(Date.now() / 1000)
        const access_token = makeJwt({ sub: acct.id, aal: 'aal1', exp: now + 3600 })
        state.tokenUsers.set(access_token, { id: acct.id, email: acct.email })
        return send(200, {
          access_token, refresh_token: 'refresh-' + acct.id, token_type: 'bearer', expires_in: 3600, expires_at: now + 3600,
          user: { id: acct.id, aud: 'authenticated', role: 'authenticated', email: acct.email, app_metadata: {}, user_metadata: { name: acct.name }, identities: [{ id: acct.id }], created_at: '2026-01-01T00:00:00Z' },
        })
      }
      if (url.pathname === '/auth/v1/signup') {
        const { email, password, data } = JSON.parse(raw || '{}')
        const key = String(email).toLowerCase()
        if (state.accounts?.has(key)) {
          // Supabase's anti-enumeration answer for an existing address: a user object with NO identities.
          return send(200, { id: '00000000-0000-4000-8000-000000000000', aud: 'authenticated', email: key, identities: [], app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' })
        }
        const id = 'aaaaaaaa-0000-4000-8000-' + String(state.accounts?.size ?? 0).padStart(12, '0')
        state.accounts?.set(key, { id, email: key, password, confirmed: false, name: data?.name })
        return send(200, { id, aud: 'authenticated', email: key, identities: [{ id }], app_metadata: {}, user_metadata: data || {}, created_at: '2026-01-01T00:00:00Z' })
      }
      if (url.pathname === '/auth/v1/token') return send(400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token' })
      if (url.pathname === '/auth/v1/logout') return send(204)

      // ---- orders / payment proofs / storage (stateful, only what the payment routes touch) ----
      if (url.pathname === '/rest/v1/orders' && req.method === 'GET' && state.orders) {
        if (state.failOrderLookup) return send(500, { code: 'XX000', message: 'order lookup down', details: null, hint: null })
        const id = url.search.match(/[?&]id=eq\.([0-9a-f-]{36})/)?.[1]
        const owner = url.search.match(/customer_id=eq\.([0-9a-f-]{36})/)?.[1]
        const o = id && state.orders.get(id)
        const visible = o && (!owner || o.customer_id === owner)
        return send(200, visible ? [o] : [], { 'content-range': visible ? '0-0/1' : '*/0' })
      }
      if (url.pathname === '/rest/v1/orders' && req.method === 'GET' && state.failOrderLookup) {
        return send(500, { code: 'XX000', message: 'order lookup down', details: null, hint: null })
      }
      if (url.pathname === '/rest/v1/webhook_events' && req.method === 'PATCH' && state.failWebhookUpdate) {
        return send(500, { code: 'XX000', message: 'webhook update down', details: null, hint: null })
      }
      if (url.pathname === '/rest/v1/rpc/claim_webhook_event') {
        if (state.webhookClaimResult === 'error') return send(500, { code: 'XX000', message: 'claim down', details: null, hint: null })
        return send(200, state.webhookClaimResult || 'claimed')
      }
      if (url.pathname === '/rest/v1/rpc/register_payment_proof') {
        if (state.proofRpcError) return send(400, { code: 'P0001', message: state.proofRpcError, details: null, hint: null })
        if (state.failProofInsert) return send(500, { code: 'XX000', message: 'boom', details: null, hint: null })
        const a = JSON.parse(raw || '{}')
        state.proofs?.push({ order_id: a.p_order, customer_id: a.p_customer, storage_path: a.p_storage_path, mime_type: a.p_mime_type, size_bytes: a.p_size_bytes, sha256: a.p_sha256 })
        return send(200, { proof_id: '22222222-2222-4222-8222-222222222222', order_id: a.p_order, payment_status: 'proof_submitted', proof_count: state.proofs?.length ?? 1 })
      }
      if (url.pathname === '/rest/v1/payment_proofs') {
        if (req.method === 'GET' || req.method === 'HEAD') return send(200, [], { 'content-range': `*/${state.proofs?.length ?? 0}` })
        if (req.method === 'POST') {
          if (state.failProofInsert) return send(500, { code: 'XX000', message: 'boom', details: null, hint: null })
          state.proofs?.push(JSON.parse(raw || '{}'))
          return send(201, undefined)
        }
      }
      if (url.pathname.startsWith('/storage/v1/object/list/payment-proofs')) {
        const { prefix = '', search = '' } = JSON.parse(raw || '{}')
        const names = [...(state.objects || [])].filter((p) => p.startsWith(prefix + '/') && p.slice(prefix.length + 1).includes(search)).map((p) => ({ name: p.slice(prefix.length + 1), id: 'x' }))
        return send(200, names)
      }
      if (url.pathname.startsWith('/storage/v1/object/payment-proofs/') && (req.method === 'POST' || req.method === 'PUT')) {
        if (state.failStorage) return send(500, { statusCode: '500', error: 'Internal', message: 'storage down' })
        state.objects?.add(decodeURIComponent(url.pathname.replace('/storage/v1/object/payment-proofs/', '')))
        return send(200, { Id: 'obj', Key: 'payment-proofs/x' })
      }
      if (url.pathname === '/storage/v1/object/payment-proofs' && req.method === 'DELETE') {
        for (const p of JSON.parse(raw || '{}').prefixes || []) state.objects?.delete(p)
        return send(200, [])
      }
      if (url.pathname === '/rest/v1/rpc/create_order_secure') {
        if (state.rpcError) return send(400, { code: 'P0001', message: state.rpcError, details: null, hint: null })
        const a = JSON.parse(raw || '{}')
        return send(200, { order_id: state.nextOrderId || '11111111-1111-4111-8111-111111111111', subtotal: 1000, discount: 0, credit_applied: 0, total: state.orderTotal ?? 1000, payment_method: a.p_payment_method, payment_status: 'pending', replayed: false })
      }
      if (url.pathname === '/rest/v1/rpc/mark_proof_submitted') return send(200, null)
      if (url.pathname === '/rest/v1/coupons' && req.method === 'GET' && state.coupons) {
        const m = url.search.match(/code=eq\.([A-Za-z0-9_-]+)/)
        const c = m && state.coupons.get(m[1].toUpperCase())
        return send(200, c ? [c] : [], { 'content-range': c ? '0-0/1' : '*/0' })
      }
      if (url.pathname === '/rest/v1/admin_users' && req.method === 'GET') {
        const m = url.search.match(/user_id=eq\.([0-9a-f-]{36})/)
        const row = m && state.admins.get(m[1])
        // PostgREST answers a filtered GET with an array (maybeSingle() unwraps it).
        return send(200, row ? [{ role: row.role, is_active: row.is_active }] : [], { 'content-range': row ? '0-0/1' : '*/0' })
      }
      if (url.pathname === '/rest/v1/rpc/rate_limit_hit') {
        if (state.rateMalformed !== undefined) return send(200, state.rateMalformed)
        // Same semantics as public.rate_limit_hit(): count per key, allowed while count <= limit.
        const { p_key, p_limit } = JSON.parse(raw || '{}')
        state.rate ??= new Map()
        const hits = (state.rate.get(p_key) || 0) + 1
        state.rate.set(p_key, hits)
        return send(200, [{ allowed: hits <= p_limit, remaining: Math.max(p_limit - hits, 0), retry_after: hits <= p_limit ? 0 : 60 }])
      }
      if (url.pathname === '/rest/v1/customers' && req.method === 'GET') {
        const m = url.search.match(/id=eq\.([0-9a-f-]{36})/)
        const acct = m && [...(state.accounts?.values() || [])].find((a) => a.id === m[1])
        return send(200, acct ? [{ id: acct.id, name: acct.name || 'Test', email: acct.email, phone: null, address: null, account_credit: 0 }] : [], { 'content-range': '*/0' })
      }
      if (url.pathname.startsWith('/rest/v1/')) {
        if (req.method === 'GET' || req.method === 'HEAD') return send(200, [], { 'content-range': '*/0' })
        return send(201, undefined)
      }
      return send(404, { error: 'mock: not found' })
    })
  })
  return new Promise((resolve) => {
    server.listen(MOCK_PORT, '127.0.0.1', () => resolve({ server, log, close: () => new Promise((r) => server.close(r)) }))
  })
}
