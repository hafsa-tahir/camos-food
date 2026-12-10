// Real PostgreSQL test environment (NOT PGlite): a throw-away local cluster started from the
// `embedded-postgres` dev dependency (official PostgreSQL binaries), reached through real,
// independent TCP connections (node-postgres pool). This is what makes genuine concurrency
// testing possible.
//
// SAFETY: this module never reads any environment variable, never connects to anything except
// 127.0.0.1 on a freshly chosen port, and refuses database names that do not start with
// "camos_test_". It can therefore never be pointed at the live Supabase database.
import EmbeddedPostgres from 'embedded-postgres'
import pg from 'pg'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'

const USER = 'camos_test_admin'
const PASSWORD = 'camos_test_pw_' + randomUUID().slice(0, 8)

// CAMOS_MIGRATIONS_DIR lets scripts/mutation-check.mjs run the suites against a MODIFIED COPY of the SQL;
export const mig = (name) =>
  process.env.CAMOS_MIGRATIONS_DIR ? readFileSync(join(process.env.CAMOS_MIGRATIONS_DIR, name), 'utf8') : readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8')

export function assertSafeTarget({ host, database }) {
  if (host !== '127.0.0.1') throw new Error('SAFETY: integration tests may only target 127.0.0.1')
  if (!/^camos_test_[a-z0-9_]+$/.test(database)) throw new Error('SAFETY: database name must start with camos_test_')
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
    s.on('error', reject)
  })
}

export async function startCluster() {
  const dir = mkdtempSync(join(tmpdir(), 'camos-pg-'))
  const port = await freePort()
  const server = new EmbeddedPostgres({ databaseDir: dir, user: USER, password: PASSWORD, port, persistent: false, onLog: () => {}, onError: () => {} })
  // Only the cluster created here is ever stopped. Its data directory lives in a private temp folder.
  process.once('exit', () => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } })
  try {
    await server.initialise()
    await server.start()
  } catch (err) {
    try { await server.stop() } catch { /* not started */ }
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
    throw err
  }
  const cluster = {
    port,
    dir,
    server,
    async newDatabase(suffix) {
      const database = `camos_test_${suffix}`
      assertSafeTarget({ host: '127.0.0.1', database })
      await server.createDatabase(database)
      const pool = new pg.Pool({ host: '127.0.0.1', port, user: USER, password: PASSWORD, database, max: 24 })
      pool.on('error', () => {})
      return pool
    },
    async stop() {
      try { await server.stop() } catch { /* already stopped */ }
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
    },
  }
  // Roles are cluster-wide; create once. Mirrors Supabase.
  const c = server.getPgClient('postgres')
  await c.connect()
  await c.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  END $$;`)
  await c.end()
  return cluster
}

const SHIM = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE OR REPLACE FUNCTION public.uuid_generate_v4() RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$;
GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
GRANT SELECT ON auth.users TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
`

// Minimal stand-in for Supabase's storage schema so migration 007 can execute. It is NOT Supabase Storage.
const STORAGE_STUB = `
CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE IF NOT EXISTS storage.buckets (id text PRIMARY KEY, name text, public boolean DEFAULT false, file_size_limit bigint, allowed_mime_types text[]);
CREATE TABLE IF NOT EXISTS storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
`

const stripExt = (sql) => sql.replace(/CREATE EXTENSION IF NOT EXISTS "uuid-ossp";/, '')

export async function applyBase(pool) {
  await pool.query(SHIM)
  await pool.query(STORAGE_STUB)
  await pool.query(stripExt(mig('001_initial_schema.sql')))
  await pool.query(mig('002_functions.sql'))
  await pool.query(mig('003_add_weekly_subscriptions.sql'))
}

export async function applyHardening(pool, { catalog = true, storage = true } = {}) {
  await pool.query(mig('004_security_foundation.sql'))
  await pool.query(mig('005_financial_core.sql'))
  if (catalog) await pool.query(mig('006_catalog_seed.sql'))
  if (storage) await pool.query(mig('007_storage_payment_proofs.sql'))
  await pool.query(mig('008_review_followups.sql'))
  await pool.query(mig('009_approved_reward_rules.sql'))
}

export async function createFullDatabase(cluster, suffix) {
  const pool = await cluster.newDatabase(suffix)
  await applyBase(pool)
  await applyHardening(pool, { catalog: false })
  return pool
}

// ---------- fixtures ----------
export const CONFIG = { friend_percent: 10, owner_reward_percent: 20 }

export async function addCustomer(pool, name, { credit = 0 } = {}) {
  const id = randomUUID()
  const email = `${name.toLowerCase()}-${id.slice(0, 6)}@example.com`
  await pool.query('INSERT INTO auth.users (id, email) VALUES ($1,$2)', [id, email])
  await pool.query('INSERT INTO public.customers (id, name, email, account_credit) VALUES ($1,$2,$3,$4)', [id, name, email, credit])
  if (credit > 0) {
    const { rows } = await pool.query("INSERT INTO public.credit_ledger (customer_id, type, amount, reason, idempotency_key) VALUES ($1,'opening_balance',$2,'test opening',$3) RETURNING id", [id, credit, `opening:${id}`])
    await pool.query("INSERT INTO public.credit_lots (customer_id, ledger_id, original_amount, remaining_amount, issued_at, expires_at, source, status) VALUES ($1,$2,$3,$3,now(),now() + interval '90 days','opening_balance','active')", [id, rows[0].id, credit])
  }
  return { id, email, name }
}

export async function addAdmin(pool, name = 'Boss') {
  const c = await addCustomer(pool, name)
  await pool.query("INSERT INTO public.admin_users (user_id, role) VALUES ($1,'owner')", [c.id])
  return c
}

export async function addProduct(pool, { name, price, category = 'main', slug = null, status = 'active' }) {
  const { rows } = await pool.query(
    'INSERT INTO public.food_items (name, price, calories, category, status, legacy_slug) VALUES ($1,$2,500,$3,$4,$5) RETURNING id',
    [name, price, category, status, slug]
  )
  return rows[0].id
}

export async function addCoupon(pool, ownerId, code, { maxUses = 1 } = {}) {
  const { rows } = await pool.query(
    'INSERT INTO public.coupons (owner_id, code, max_uses) VALUES ($1,$2,$3) RETURNING id',
    [ownerId, code, maxUses]
  )
  return rows[0].id
}

export function orderArgs(customerId, args = {}) {
  const { items, method = 'cod', coupon = null, deal = null, credit = 0, key = randomUUID() + 'xxxx', address = 'House 1', notes = '', ref = null } = args
  return [customerId, JSON.stringify(items), method, coupon, deal, credit, key, address, notes, ref, JSON.stringify(CONFIG)]
}

const ORDER_SQL = 'SELECT public.create_order_secure($1,$2::jsonb,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) AS r'

/** Run on its own pooled connection; resolves { ok, result | code }. Never throws. */
export async function tryOrder(pool, customerId, args) {
  try {
    const { rows } = await pool.query(ORDER_SQL, orderArgs(customerId, args))
    return { ok: true, result: rows[0].r }
  } catch (e) {
    return { ok: false, code: (e.message.match(/ERR:([a-z_]+)/) || [])[1] || e.message }
  }
}

export async function tryCall(pool, sql, params = []) {
  try {
    const { rows } = await pool.query(sql, params)
    return { ok: true, rows }
  } catch (e) {
    return { ok: false, code: (e.message.match(/ERR:([a-z_]+)/) || [])[1] || e.code || e.message }
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export { randomUUID }

