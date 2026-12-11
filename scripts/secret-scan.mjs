// Lightweight secret scanner (no external service). Scans tracked files AND git history.
// Prints file names / commit ids only, NEVER the matched value. Exit code 1 if anything suspicious is found.
// Run: node scripts/secret-scan.mjs
import { execFileSync } from 'node:child_process'

const PATTERNS = [
  ['Supabase/JWT-style key', 'eyJhbGciOi[A-Za-z0-9_-]{30,}\\.[A-Za-z0-9_-]{20,}\\.[A-Za-z0-9_-]{20,}'],
  ['Stripe secret key', 'sk_(live|test)_[A-Za-z0-9]{20,}'],
  ['Stripe webhook secret', 'whsec_[A-Za-z0-9]{20,}'],
  ['Private key block', '-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----'],
  ['Hard-coded admin secret', 'ADMIN_SECRET_KEY\\s*=\\s*[^\\s#]{6,}'],
  ['Postgres URL with password', 'postgres(ql)?://[^:\\s]+:[^@\\s]{4,}@'],
]
const EXCLUDE = [':!package-lock.json', ':!.env.example']
// Reviewed historical false positives: commit -> reason. Values are fake test fixtures, never real credentials.
// Only the listed commit is ignored for the listed label; any NEW match anywhere is still reported.
const HISTORY_ALLOWLIST = {
  'Hard-coded admin secret': {
    ff64600: 'fake per-test fixture strings in tests/unit/admin-session.test.mjs (reviewed)',
    c6a16ad: 'commit only REMOVES those fake fixture lines (0 added matches, reviewed)',
  },
}
const git = (args) => {
  try {
    return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    // git grep exits 1 when nothing matches. Any other failure must NOT be reported as "clean".
    if (e.status === 1) return e.stdout?.toString() ?? ''
    throw new Error(`git ${args[0]} failed (exit ${e.status}): ${(e.stderr?.toString() || '').split('\n')[0]}`)
  }
}

let findings = 0
for (const [label, re] of PATTERNS) {
  const files = git(['grep', '-l', '-E', '-e', re, '--', '.', ...EXCLUDE]).split('\n').filter(Boolean)
  const allow = HISTORY_ALLOWLIST[label] || {}
  const commits = git(['log', '--all', '--format=%h', `-G${re}`, '--', '.', ...EXCLUDE])
    .split('\n')
    .filter(Boolean)
    .filter((h) => !Object.keys(allow).some((a) => h.startsWith(a) || a.startsWith(h)))
  if (files.length) {
    findings += files.length
    console.log(`[WORKING TREE] ${label}: ${files.join(', ')}`)
  }
  if (commits.length) {
    findings += commits.length
    console.log(`[HISTORY]      ${label}: commits ${commits.slice(0, 10).join(', ')}${commits.length > 10 ? ' …' : ''}`)
  }
}
const envFiles = git(['log', '--all', '--name-only', '--format=', '--', '.env', '.env.local', '.env.production']).split('\n').filter(Boolean)
if (envFiles.length) {
  findings += envFiles.length
  console.log(`[HISTORY] real .env files were committed: ${[...new Set(envFiles)].join(', ')}`)
}
console.log(findings === 0 ? 'secret-scan: clean (no matches in tracked files or history)' : `secret-scan: ${findings} finding(s) - review (values intentionally not printed)`)
process.exit(findings === 0 ? 0 : 1)
