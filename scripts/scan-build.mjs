// Scans the production build output (.next) for privileged credentials.
//  1. Any literal value taken from the developer's .env files for a SECRET-looking variable name
//     (service role, secret, webhook, password, private) must not appear in ANY build output.
//  2. Any JWT whose payload role is "service_role" must not appear in the client bundle.
// Values are compared in memory and NEVER printed - only variable names and file paths are reported.
// Run after `next build`:  node scripts/scan-build.mjs
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('../', import.meta.url)
const secretNames = /(SERVICE_ROLE|SECRET|WEBHOOK|PASSWORD|PRIVATE|_TOKEN|DATABASE_URL|DB_URL)/i
const publicNames = /^NEXT_PUBLIC_/

const secrets = [] // { name, value }
for (const f of ['.env', '.env.local', '.env.production', '.env.production.local']) {
  const p = new URL(f, root)
  if (!existsSync(p)) continue
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!m) continue
    const [, name, rawValue] = m
    const value = rawValue.trim().replace(/^['"]|['"]$/g, '')
    if (publicNames.test(name) || !secretNames.test(name) || value.length < 12) continue
    secrets.push({ name, value })
  }
}

const files = []
const walk = (dir) => {
  for (const n of readdirSync(dir)) {
    const f = join(dir, n)
    if (f === join(buildDir, 'dev') || f === join(buildDir, 'cache')) continue // dev-server scratch / compiler cache, never deployed
    const s = statSync(f)
    if (s.isDirectory()) walk(f)
    else if (/\.(js|mjs|cjs|json|html|rsc|txt|map|body|meta)$/.test(n) && s.size < 50 * 1024 * 1024) files.push(f)
  }
}
const buildDir = new URL('.next', root).pathname.replace(/^\/([A-Za-z]:)/, '$1')
if (!existsSync(buildDir)) {
  console.error('scan-build: no .next directory (run `next build` first)')
  process.exit(2)
}
walk(buildDir)

let findings = 0
const jwtRe = /eyJ[A-Za-z0-9_-]{10,}\.([A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}/g
for (const f of files) {
  const text = readFileSync(f, 'utf8')
  for (const s of secrets) {
    if (text.includes(s.value)) {
      findings++
      console.log(`[BUILD] value of ${s.name} appears in ${f.replace(buildDir, '.next')}`)
    }
  }
  const clientSide = f.includes(`${join(buildDir, 'static')}`) || f.endsWith('.html')
  if (clientSide) {
    for (const m of text.matchAll(jwtRe)) {
      try {
        const payload = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'))
        if (payload.role === 'service_role') {
          findings++
          console.log(`[BUILD] a service_role JWT is present in client output ${f.replace(buildDir, '.next')}`)
        }
      } catch { /* not a JWT */ }
    }
  }
}
console.log(`scan-build: checked ${files.length} files against ${secrets.length} secret-named variables (${secrets.map((s) => s.name).join(', ') || 'none'}).`)
console.log(findings === 0 ? 'scan-build: clean' : `scan-build: ${findings} finding(s)`)
process.exit(findings === 0 ? 0 : 1)

