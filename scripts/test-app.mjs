// Builds the app ONCE (against the local Supabase mock env, never real credentials) and runs the HTTP
// security tests, the auth tests and the browser smoke tests against that build.
import { spawnSync } from 'node:child_process'
import { buildApp } from '../tests/http/stack.mjs'

const STRIPE = { STRIPE_SECRET_KEY: 'sk_test_' + 'b'.repeat(24), STRIPE_WEBHOOK_SECRET: 'whsec_test_' + 'a'.repeat(24) }
console.log('building the application for the test stack ...')
buildApp(STRIPE)
const env = { ...process.env, APP_TESTS_PREBUILT: '1' }
let failed = false
for (const files of [['tests/http/security-http.test.mjs', 'tests/http/auth-http.test.mjs', 'tests/http/payment-http.test.mjs'], ['tests/e2e/browser-smoke.test.mjs']]) {
  const r = spawnSync(process.execPath, ['--test', '--no-warnings', '--test-concurrency=1', '--test-timeout=900000', ...files], { stdio: 'inherit', env })
  if (r.status !== 0) failed = true
}
process.exit(failed ? 1 : 0)
