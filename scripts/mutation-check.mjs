// Mutation testing for the financial / security SQL, done ONLY on temporary COPIES of the migrations.
// The authoritative files in supabase/migrations are never modified (a hash check before and after proves it).
// For each mutation: copy the migrations to a temp dir, apply one weakening change, run a test suite against the
// copy (CAMOS_MIGRATIONS_DIR), and expect the suite to FAIL. A mutation that survives is reported honestly;
// it is either a test gap or an equivalent mutant (another control still protects the invariant).
//
// Run: node scripts/mutation-check.mjs [--only M2,M6]
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SRC = new URL('../supabase/migrations/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const hashAll = () => createHash('sha256').update(readdirSync(SRC).sort().map((f) => readFileSync(join(SRC, f))).join('')).digest('hex').slice(0, 16)

const PG = 'tests/pg/concurrency.test.mjs'
const RLS = 'tests/pg/rls.test.mjs'
const DB = 'tests/db/security.test.mjs'

const M = [
  { id: 'M1', what: 'remove the (customer, idempotency key) advisory lock', file: '005_financial_core.sql', find: "  PERFORM pg_advisory_xact_lock(hashtextextended(p_customer::text || ':' || p_idempotency_key, 0));", replace: '', suite: PG },
  { id: 'M2', what: 'coupon lookup without FOR UPDATE row lock', file: '005_financial_core.sql', find: 'AND archived_at IS NULL FOR UPDATE;', replace: 'AND archived_at IS NULL;', suite: PG },
  { id: 'M3', what: 'remove the balance guard in _credit_apply (CHECK constraint still present)', file: '005_financial_core.sql', find: 'WHERE id = p_customer AND account_credit + p_amount >= 0;', replace: 'WHERE id = p_customer;', suite: PG, mayBeEquivalent: 'customers_credit_nonneg CHECK still refuses negative balances' },
  { id: 'M3b', what: 'remove the balance guard AND the non-negative CHECK', file: '005_financial_core.sql', find: 'WHERE id = p_customer AND account_credit + p_amount >= 0;', replace: 'WHERE id = p_customer;', extra: { file: '004_security_foundation.sql', find: "SELECT public._add_constraint_if_missing('public.customers',   'customers_credit_nonneg',     'CHECK (account_credit >= 0)');", replace: '' }, suite: PG },
  { id: 'M4', what: 'idempotency conflict check removed (same key, different cart replays silently)', file: '005_financial_core.sql', find: "IF v_existing.request_hash IS NOT NULL AND v_existing.request_hash <> v_hash THEN", replace: 'IF FALSE THEN', suite: PG },
  { id: 'M5', what: 'let customers update their own account_credit (column grant)', file: '004_security_foundation.sql', find: 'GRANT UPDATE (name, phone, address, avatar_url) ON public.customers TO authenticated;', replace: 'GRANT UPDATE (name, phone, address, avatar_url, account_credit) ON public.customers TO authenticated;', suite: RLS },
  { id: 'M6', what: 'let customers EXECUTE the financial functions', file: '005_financial_core.sql', find: "EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);", replace: "EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role, authenticated', f);", suite: RLS },
  { id: 'M7', what: 'restore a USING(true) policy on weekly_subscriptions', file: '004_security_foundation.sql', find: "CREATE POLICY weekly_subscriptions_select_own ON public.weekly_subscriptions\n  FOR SELECT TO authenticated USING (customer_id IS NOT NULL AND customer_id = auth.uid());", replace: "CREATE POLICY weekly_subscriptions_select_own ON public.weekly_subscriptions\n  FOR SELECT TO authenticated USING (true);", suite: RLS },
  { id: 'M8', what: 'let customers insert orders directly', file: '004_security_foundation.sql', find: 'GRANT SELECT ON public.orders TO authenticated;', replace: 'GRANT SELECT, INSERT, UPDATE ON public.orders TO authenticated;', suite: RLS },
  { id: 'M9', what: 'pay a referral reward even for orders fully covered by credit', file: '005_financial_core.sql', find: "IF NOT v_red.is_self AND v_red.reward_amount > 0 AND v_order.total > 0 THEN", replace: 'IF NOT v_red.is_self AND v_red.reward_amount > 0 THEN', suite: DB },
  { id: 'M10', what: 'settle without checking that the received amount covers the total', file: '005_financial_core.sql', find: 'IF p_received IS NOT NULL AND p_received < v_order.total THEN', replace: 'IF FALSE THEN', suite: DB },
  { id: 'M11', what: 'increment_credit executable again (broken privilege)', file: '004_security_foundation.sql', find: 'REVOKE ALL ON FUNCTION public.increment_credit(UUID, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;', replace: '', suite: RLS },
  { id: 'M12', what: 'admin_adjust_credit no longer checks the actor is an admin', file: '005_financial_core.sql', find: "IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM public.admin_users WHERE user_id = p_actor AND is_active) THEN\n    RAISE EXCEPTION 'ERR:not_admin';\n  END IF;\n  IF p_reason IS NULL", replace: "IF p_reason IS NULL", suite: DB },
]

const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1].split(',') : null
const before = hashAll()
const results = []
for (const m of M) {
  if (only && !only.includes(m.id)) continue
  const dir = mkdtempSync(join(tmpdir(), 'camos-mut-'))
  try {
    cpSync(SRC, dir, { recursive: true })
    const apply = (file, find, replace) => {
      const p = join(dir, file)
      const text = readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
      const n = text.split(find.replace(/\r\n/g, '\n')).length - 1
      if (n !== 1) throw new Error(`${m.id}: pattern found ${n} times in ${file} (expected exactly 1)`)
      writeFileSync(p, text.replace(find.replace(/\r\n/g, '\n'), replace))
    }
    apply(m.file, m.find, m.replace)
    if (m.extra) apply(m.extra.file, m.extra.find, m.extra.replace)
    // spawnSync's own timeout kills only this child process; nothing is killed by name.
    const r = spawnSync(process.execPath, ['--test', '--no-warnings', '--test-timeout=90000', m.suite], {
      env: { ...process.env, CAMOS_MIGRATIONS_DIR: dir }, encoding: 'utf8', timeout: 240000, maxBuffer: 32 * 1024 * 1024,
    })
    const out = (r.stdout || '') + (r.stderr || '')
    const fails = (out.match(/^ℹ fail (\d+)/m) || [])[1]
    const passes = (out.match(/^ℹ pass (\d+)/m) || [])[1]
    const timedOut = r.error && /ETIMEDOUT/.test(String(r.error))
    const caught = timedOut ? 'TIMEOUT' : r.status !== 0 ? 'CAUGHT' : 'SURVIVED'
    results.push({ id: m.id, what: m.what, suite: m.suite, caught, pass: passes, fail: fails, note: caught === 'SURVIVED' ? m.mayBeEquivalent || 'TEST GAP' : '' })
  } catch (e) {
    results.push({ id: m.id, what: m.what, suite: m.suite, caught: 'ERROR', note: String(e.message).slice(0, 120) })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const after = hashAll()
console.log('\nMutation results (suite run against a MUTATED COPY):')
for (const r of results) console.log(`${r.id.padEnd(4)} ${r.caught.padEnd(9)} pass=${r.pass ?? '-'} fail=${r.fail ?? '-'}  ${r.suite}  | ${r.what}${r.note ? '  [' + r.note + ']' : ''}`)
console.log(`\nauthoritative migrations hash before=${before} after=${after} -> ${before === after ? 'UNCHANGED' : 'CHANGED (BUG)'}`)
const bad = results.filter((r) => ['SURVIVED', 'ERROR', 'TIMEOUT'].includes(r.caught) && !r.note.startsWith('customers_credit'))
process.exit(before !== after || bad.length ? 1 : 0)

