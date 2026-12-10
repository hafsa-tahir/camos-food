import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const read = (p) => readFileSync(join(root, p), 'utf8')
const walk = (dir, out = []) => {
  for (const name of readdirSync(join(root, dir))) {
    const p = join(dir, name)
    if (statSync(join(root, p)).isDirectory()) walk(p, out)
    else out.push(p.replace(/\\/g, '/'))
  }
  return out
}
const src = walk('src').filter((f) => /\.(ts|tsx)$/.test(f))
const strip = (code) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

describe('static security regression guards', () => {
  test('login + signup never touch privileged auth admin APIs (no password reset / auto-confirm / account creation)', () => {
    for (const f of ['src/app/api/auth/login/route.ts', 'src/app/api/auth/signup/route.ts']) {
      const code = strip(read(f))
      for (const banned of ['auth.admin', 'updateUserById', 'createUser(', 'listUsers', 'email_confirm', 'ADMIN_SECRET_KEY', 'ADMIN_EMAIL', 'ADMIN_PASSWORD']) {
        assert.equal(code.includes(banned), false, `${f} must not contain "${banned}"`)
      }
    }
  })

  test('no source file authorises anyone from a legacy header/raw cookie/hardcoded email, and ADMIN_* env vars stay inside server-only adminSession.ts', () => {
    for (const f of src) {
      const code = strip(read(f))
      for (const banned of ['x-admin-key', "cookieStore.get('admin_key')", 'camosfoodapp@', 'admin@camosfoods.com', 'NEXT_PUBLIC_ADMIN_']) {
        assert.equal(code.includes(banned), false, `${f} must not contain "${banned}"`)
      }
      if (f !== 'src/lib/security/adminSession.ts') {
        for (const banned of ['process.env.ADMIN_SECRET_KEY', 'process.env.ADMIN_EMAIL']) {
          assert.equal(code.includes(banned), false, `${f} must not read "${banned}" directly`)
        }
      }
    }
  })

  test('every /api/admin handler calls requireAdmin() before creating a service-role client', () => {
    const routes = src.filter((f) => f.startsWith('src/app/api/admin/') && f.endsWith('route.ts'))
    assert.ok(routes.length >= 5)
    for (const f of routes) {
      const code = strip(read(f))
      const handlers = [...code.matchAll(/export async function (GET|POST|PUT|PATCH|DELETE)\b[\s\S]*?(?=\nexport async function |\s*$)/g)]
      assert.ok(handlers.length > 0, f)
      for (const h of handlers) {
        const body = h[0]
        const auth = body.indexOf('requireAdmin(')
        assert.ok(auth !== -1, `${f} ${h[1]} must call requireAdmin()`)
        const svc = body.indexOf('createServiceClient(')
        assert.ok(svc === -1 || auth < svc, `${f} ${h[1]} must authorise BEFORE createServiceClient()`)
      }
    }
  })

  test('no destructive bulk order endpoints exist', () => {
    const code = strip(read('src/app/api/admin/orders/route.ts'))
    assert.equal(/export async function DELETE/.test(code), false)
    assert.equal(/reset_amounts|clear_all/.test(code), false)
    const ui = read('src/app/admin/page.tsx')
    assert.equal(/clearAllOrderHistory|resetAllRevenueAmounts|deleteSingleOrder/.test(ui), false)
  })

  test('service-role key and privileged modules are never referenced from client components', () => {
    for (const f of src) {
      const code = read(f)
      if (!/^\s*['"]use client['"]/.test(code)) continue
      assert.equal(/SUPABASE_SERVICE_ROLE_KEY|createServiceClient|lib\/supabase\/server|lib\/security\/(admin|audit|rateLimit)|server-only/.test(code), false, `${f} is a client component importing server-only code`)
    }
  })

  test('privileged modules are marked server-only', () => {
    for (const f of ['src/lib/supabase/server.ts', 'src/lib/security/admin.ts', 'src/lib/security/adminSession.ts', 'src/lib/security/audit.ts', 'src/lib/security/rateLimit.ts', 'src/lib/security/errors.ts', 'src/lib/payments/stripe.ts', 'src/lib/catalog.ts']) {
      assert.match(read(f), /import 'server-only'/, f)
    }
  })

  test('Math.random is not used anywhere under src (coupon codes etc. use crypto)', () => {
    for (const f of src) assert.equal(/Math\.random\(/.test(strip(read(f))), false, `${f} uses Math.random`)
  })

  test('orders API never trusts client money fields and no longer falls back to arbitrary products', () => {
    const code = strip(read('src/app/api/orders/route.ts'))
    assert.match(code, /\.strict\(\)/)
    assert.equal(/price|total|subtotal/.test(code.match(/const orderSchema[\s\S]*?\.strict\(\)\s*\n/)?.[0] ?? ''), false, 'order schema must not accept price/total')
    for (const banned of ['activeFallback', 'dbFoodItems[0]', 'allDbFoodItems[0]', 'includes(f.name.toLowerCase())', 'REAL_MENU_ITEMS']) {
      assert.equal(code.includes(banned), false, banned)
    }
  })

  test('Stripe is lazily configured and the checkout success URL cannot mark an order paid', () => {
    assert.equal(/new Stripe\(/.test(strip(read('src/app/api/orders/route.ts'))), false)
    const orders = strip(read('src/app/api/orders/route.ts'))
    assert.equal(/origin'\)|headers\.get\('origin/.test(orders), false, 'redirect URLs must not come from the Origin header')
    const webhook = strip(read('src/app/api/webhooks/stripe/route.ts'))
    assert.match(webhook, /webhook_events/)
    assert.match(webhook, /constructEvent\(rawBody/)
    assert.match(webhook, /amount_total/)
  })

  test('RLS migration revokes customer write access to financial columns/tables', () => {
    const sql = read('supabase/migrations/004_security_foundation.sql')
    assert.match(sql, /REVOKE ALL ON public\.customers FROM PUBLIC, anon, authenticated/)
    assert.match(sql, /GRANT UPDATE \(name, phone, address, avatar_url\) ON public\.customers/)
    assert.match(sql, /DROP POLICY IF EXISTS "weekly_subscriptions_all"/)
    assert.match(sql, /DROP POLICY IF EXISTS "coupons_insert_own"/)
    assert.doesNotMatch(strip(sql.replace(/--.*$/gm, '')), /FOR ALL USING \(TRUE\)/i)
  })

  test('lint suppression is not used to hide problems in application code', () => {
    for (const f of src) {
      assert.equal(/eslint-disable/.test(read(f)), false, `${f} must not disable ESLint rules`)
    }
  })

  test('security-critical modules contain no explicit any', () => {
    for (const f of src.filter((x) => x.startsWith('src/lib/security/') || x.startsWith('src/lib/payments/') || x.startsWith('src/lib/rewards/') || x === 'src/lib/validation.ts')) {
      assert.equal(/:\s*any\b|as any\b|<any>/.test(strip(read(f))), false, `${f} must not use any`)
    }
  })

  test('the CSP stays honest: report-only header is the only one claimed, and no wildcard script origin exists', () => {
    const cfg = read('next.config.ts')
    assert.ok(cfg.includes('Content-Security-Policy-Report-Only'))
    const scriptSrc = (cfg.match(/script-src[^`]*/) || [''])[0]
    assert.equal(/\*|http:|data:/.test(scriptSrc.replace(/https:\/\/\*\./g, '')), false, 'script-src must not allow wildcard / http / data origins')
    assert.equal(/unsafe-eval/.test(scriptSrc) && !/isProd/.test(scriptSrc), false, 'unsafe-eval only outside production')
  })

  test('the cart never trusts stored prices: checkout aligns them with the live catalog', () => {
    assert.ok(read('src/store/cartStore.ts').includes('syncPrices'))
    assert.ok(read('src/app/(customer)/cart/checkout/page.tsx').includes('syncPrices'))
  })
})

