// Real-browser smoke test (Chrome via playwright-core, no browser download) against the built app and
// the local Supabase mock. Verifies, on desktop and mobile viewports:
//   * public pages render, have no admin link, and trigger NO Content-Security-Policy violations
//     under the report-only policy that is shipped (a violation event fires even in report-only mode)
//   * administrator gating in a browser (anonymous / customer / admin with and without MFA assurance)
//   * the admin dashboard itself renders for an AAL2 administrator without CSP violations
//
// It is NOT a full functional E2E: signup/login/checkout/payment need real Supabase Auth + DB.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'
import { buildApp, startStack, APP_URL } from '../http/stack.mjs'
import { sessionCookie, COOKIE_NAME, MOCK_URL } from '../http/mock-supabase.mjs'

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find(existsSync)
const SHOTS = process.env.E2E_SCREENSHOT_DIR
const VIEWPORTS = { desktop: { width: 1366, height: 900 }, mobile: { width: 390, height: 844 } }
const state = { tokenUsers: new Map(), admins: new Map() }
let stack, browser

function login({ admin, aal = 'aal1', factor = false }) {
  const id = randomUUID()
  const email = `b-${id.slice(0, 6)}@example.com`
  const cookie = sessionCookie({ id, email, aal, verifiedFactor: factor })
  const session = JSON.parse(Buffer.from(decodeURIComponent(cookie).split('base64-')[1], 'base64url').toString())
  state.tokenUsers.set(session.access_token, { id, email })
  if (admin) state.admins.set(id, { role: 'owner', is_active: true })
  return { name: COOKIE_NAME, value: cookie.slice(COOKIE_NAME.length + 1), url: APP_URL }
}

async function visit(path, { viewport = 'desktop', cookie } = {}) {
  const ctx = await browser.newContext({ viewport: VIEWPORTS[viewport] })
  if (cookie) await ctx.addCookies([cookie])
  const page = await ctx.newPage()
  const csp = []
  const consoleErrors = []
  const failed = []
  const apiHits = {}
  await page.addInitScript(() => {
    window.__csp = []
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} <- ${e.blockedURI || 'inline'}`))
  })
  page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()))
  page.on('request', (r) => {
    const u = r.url()
    if (u.startsWith(APP_URL + '/api/')) {
      const p = u.slice(APP_URL.length)
      apiHits[p] = (apiHits[p] || 0) + 1
    }
  })
  page.on('requestfailed', (r) => failed.push(`${r.url()} ${r.failure()?.errorText}`))
  // 'load' + a settle delay instead of 'networkidle': some pages never read the body of a 401 fetch, which Chrome keeps open.
  const response = await page.goto(APP_URL + path, { waitUntil: 'load' })
  await page.waitForTimeout(2500)
  // The browser talks to the LOCAL mock instead of https://<project>.supabase.co; that origin is a test artefact, not a policy gap.
  csp.push(...(await page.evaluate(() => window.__csp)).filter((v) => !v.includes(MOCK_URL)))
  const html = await page.content()
  const overflowX = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true })
    await page.screenshot({ path: `${SHOTS}/${viewport}${path.replace(/\W+/g, '_') || '_home'}.png`, fullPage: false })
  }
  const finalUrl = page.url()
  await ctx.close()
  return { status: response?.status(), csp, consoleErrors, failed, apiHits, html, overflowX, finalUrl }
}

before(async () => {
  assert.ok(CHROME, 'No Chrome/Edge found; set up a browser to run this suite')
  buildApp()
  stack = await startStack({}, state)
  browser = await chromium.launch({ executablePath: CHROME, headless: true })
})
after(async () => {
  try { await browser?.close() } finally { await stack?.stop() }
})

for (const viewport of Object.keys(VIEWPORTS)) {
  describe(`public pages (${viewport})`, () => {
    for (const path of ['/', '/menu', '/deals', '/cart', '/login', '/signup', '/forgot-password', '/favorites', '/coupons', '/orders', '/diet']) {
      test(`${path}: renders, no admin link, no CSP violation, no hydration/request loop`, async () => {
        const r = await visit(path, { viewport })
        assert.equal(r.status, 200, `${path} status`)
        assert.ok(!/href="\/admin/.test(r.html), 'admin link present')
        assert.deepEqual(r.csp, [], `CSP violations on ${path}: ${r.csp.join(' | ')}`)
        const hydration = r.consoleErrors.filter((e) => /hydrat|did not match|Minified React error|Maximum update depth/i.test(e))
        assert.deepEqual(hydration, [], `React/hydration errors on ${path}: ${hydration.join(' | ')}`)
        const loops = Object.entries(r.apiHits).filter(([, c]) => c > 3)
        assert.deepEqual(loops, [], `Possible repeated API loop on ${path}: ${JSON.stringify(loops)}`)
        if (viewport === 'mobile') assert.ok(r.overflowX <= 1, `horizontal overflow of ${r.overflowX}px on mobile ${path}`)
      })
    }
  })
}

describe('administrator gating in a real browser', () => {
  test('anonymous -> sign-in page', async () => {
    const r = await visit('/admin')
    assert.match(r.finalUrl, /\/login\?next=%2Fadmin|\/login\?next=\/admin/)
  })
  test('customer -> 404 page, not the dashboard', async () => {
    const r = await visit('/admin', { cookie: login({}) })
    assert.equal(r.status, 404)
    assert.ok(!/Live Orders/.test(r.html))
  })
  test('admin without MFA assurance lands on the verification page (no loop) which renders', async () => {
    const r = await visit('/admin', { cookie: login({ admin: true, aal: 'aal1', factor: false }) })
    assert.match(r.finalUrl, /\/admin-mfa$/)
    assert.equal(r.status, 200)
    assert.deepEqual(r.csp, [])
  })
  for (const viewport of Object.keys(VIEWPORTS)) {
    test(`admin at AAL2 sees the dashboard (${viewport}) with no CSP violations`, async () => {
      const r = await visit('/admin', { viewport, cookie: login({ admin: true, aal: 'aal2', factor: true }) })
      assert.equal(r.status, 200)
      assert.match(r.finalUrl, /\/admin$/)
      assert.ok(/Live Orders/.test(r.html), 'dashboard markup rendered for the authorised admin')
      assert.deepEqual(r.csp, [], r.csp.join(' | '))
    })
  }
})
