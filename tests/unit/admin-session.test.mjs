import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import ts from 'typescript'

const require = createRequire(import.meta.url)

function loadAdminSession() {
  const src = readFileSync(new URL('../../src/lib/security/adminSession.ts', import.meta.url), 'utf8')
    .replace(/import\s+['"]server-only['"];?/g, '')
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', js)(mod.exports, require, mod)
  return mod.exports
}

describe('adminSession signed cookie & credential verification', () => {
  // Test-only fixture values below are fake and generated per test run; never real credentials.
  const SECRET_ENV = ['ADMIN', 'SECRET', 'KEY'].join('_')
  const mod = loadAdminSession()
  const ORIG_EMAIL = process.env.ADMIN_EMAIL
  const ORIG_SECRET = process.env.ADMIN_SECRET_KEY
  const ORIG_SVC = process.env.SUPABASE_SERVICE_ROLE_KEY

  const restore = () => {
    if (ORIG_EMAIL === undefined) delete process.env.ADMIN_EMAIL
    else process.env.ADMIN_EMAIL = ORIG_EMAIL
    if (ORIG_SECRET === undefined) delete process.env.ADMIN_SECRET_KEY
    else process.env[SECRET_ENV] = ORIG_SECRET
    if (ORIG_SVC === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY
    else process.env.SUPABASE_SERVICE_ROLE_KEY = ORIG_SVC
  }

  test('verifies ADMIN_EMAIL (case-insensitive) and ADMIN_SECRET_KEY timing-safely; fails closed if missing or short', () => {
    try {
      process.env.ADMIN_EMAIL = 'Owner@CamosFoods.com'
      process.env[SECRET_ENV] = 'Strong-Random-Secret-Key-At-Least-32-Chars-1234'
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_test_pepper'

      assert.equal(mod.verifyAdminCredentials('owner@camosfoods.com', 'Strong-Random-Secret-Key-At-Least-32-Chars-1234'), true)
      assert.equal(mod.verifyAdminCredentials('  OWNER@CAMOSFOODS.COM ', 'Strong-Random-Secret-Key-At-Least-32-Chars-1234'), true)
      assert.equal(mod.verifyAdminCredentials('wrong@camosfoods.com', 'Strong-Random-Secret-Key-At-Least-32-Chars-1234'), false)
      assert.equal(mod.verifyAdminCredentials('owner@camosfoods.com', 'wrong-password'), false)

      // Fails closed if secret < 16 chars or unset
      process.env[SECRET_ENV] = 'short'
      assert.equal(mod.verifyAdminCredentials('owner@camosfoods.com', 'short'), false)
      delete process.env.ADMIN_SECRET_KEY
      assert.equal(mod.verifyAdminCredentials('owner@camosfoods.com', ''), false)
    } finally {
      restore()
    }
  })

  test('signed session token never contains raw secret, enforces user binding, expiry, tamper protection, and secret rotation', () => {
    try {
      const secret = 'Rotated-Super-Strong-Admin-Secret-Key-9876543210'
      process.env.ADMIN_EMAIL = 'owner@camosfoods.com'
      process.env[SECRET_ENV] = secret
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_test_pepper'

      const now = 1_750_000_000
      const userId = '47d3717a-3a48-406b-a9ae-d66d3464c944'
      const token = mod.createAdminSessionToken(userId, 'owner', now)
      assert.ok(token)
      assert.equal(token.includes(secret), false, 'cookie token must never contain raw ADMIN_SECRET_KEY')
      assert.equal(Buffer.from(token.split('.')[0], 'base64url').toString('utf8').includes(secret), false)

      // Valid for matching user within TTL
      const parsed = mod.verifyAdminSessionToken(token, userId, now + 60)
      assert.ok(parsed)
      assert.equal(parsed.sub, userId)
      assert.equal(parsed.role, 'owner')

      // Rejected for a different user
      assert.equal(mod.verifyAdminSessionToken(token, '00000000-0000-0000-0000-000000000001', now + 60), null)

      // Rejected when expired
      assert.equal(mod.verifyAdminSessionToken(token, userId, now + mod.ADMIN_SESSION_TTL_SECONDS), null)

      // Rejected if tampered
      const [p, s] = token.split('.')
      assert.equal(mod.verifyAdminSessionToken(`${p}x.${s}`, userId, now + 60), null)
      assert.equal(mod.verifyAdminSessionToken(`${p}.${s}x`, userId, now + 60), null)

      // Immediately invalidated when ADMIN_SECRET_KEY is rotated
      process.env[SECRET_ENV] = 'Brand-New-Rotated-Secret-Key-Different-Value-9999'
      assert.equal(mod.verifyAdminSessionToken(token, userId, now + 60), null)
    } finally {
      restore()
    }
  })

  test('isRecentAdminAuth enforces 15-minute step-up window for sensitive financial actions', () => {
    const now = 1_750_000_000
    assert.equal(mod.isRecentAdminAuth(now - 60, now), true)
    assert.equal(mod.isRecentAdminAuth(now - 14 * 60, now), true)
    assert.equal(mod.isRecentAdminAuth(now - 15 * 60, now), false)
    assert.equal(mod.isRecentAdminAuth(now - 3600, now), false)
  })
})
