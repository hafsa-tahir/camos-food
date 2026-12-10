// Builds the real application and runs it with `next start`, pointed at a LOCAL mock of Supabase
// (never the live project). Every environment variable that exists in the developer's .env files is
// overridden (names only are read, values are never read or printed) so no live credential can leak
// into the test process.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { MOCK_URL, startMockSupabase } from './mock-supabase.mjs'

export const APP_PORT = 3199
export const APP_URL = `http://127.0.0.1:${APP_PORT}`

function envFileKeys() {
  const keys = new Set()
  for (const f of ['.env', '.env.local', '.env.production', '.env.production.local']) {
    const p = new URL(`../../${f}`, import.meta.url)
    if (!existsSync(p)) continue
    for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)
      if (m) keys.add(m[1])
    }
  }
  return keys
}

export function testEnv(extra = {}) {
  const env = { ...process.env }
  for (const k of envFileKeys()) env[k] = '' // blank everything a dotenv file could inject
  Object.assign(env, {
    NODE_ENV: 'production',
    NEXT_PUBLIC_SUPABASE_URL: MOCK_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test-anon-key-not-real',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-key-not-real',
    NEXT_PUBLIC_APP_URL: 'https://app.camos.test', // production refuses a non-https app URL (that guard is itself exercised)
    NEXT_TELEMETRY_DISABLED: '1',
    ...extra,
  })
  return env
}

export function buildApp(extra = {}) {
  if (process.env.APP_TESTS_PREBUILT === '1') return // scripts/test-app.mjs built it once for all suites
  const r = spawnSync(process.execPath, ['node_modules/next/dist/bin/next', 'build'], {
    cwd: new URL('../../', import.meta.url), env: testEnv(extra), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  })
  if (r.status !== 0) throw new Error('next build failed:\n' + (r.stdout || '').slice(-2000) + (r.stderr || '').slice(-2000))
}

export async function startApp(extra = {}) {
  const child = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-p', String(APP_PORT), '-H', '127.0.0.1'], {
    cwd: new URL('../../', import.meta.url), env: testEnv(extra), stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (d) => (output += d))
  child.stderr.on('data', (d) => (output += d))
  const deadline = Date.now() + 60_000
  for (;;) {
    try {
      const r = await fetch(`${APP_URL}/robots.txt`)
      if (r.ok) break
    } catch { /* not up yet */ }
    if (Date.now() > deadline || child.exitCode !== null) throw new Error('next start did not become ready:\n' + output.slice(-1500))
    await new Promise((r) => setTimeout(r, 500))
  }
  return { child, output: () => output, stop: () => new Promise((r) => { child.once('exit', r); child.kill() }) }
}

export async function startStack(extraEnv = {}, state) {
  const mock = await startMockSupabase(state)
  const app = await startApp(extraEnv)
  return { mock, app, async stop() { await app.stop(); await mock.close() } }
}
