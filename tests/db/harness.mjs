// Test harness: real PostgreSQL (PGlite/WASM) with a Supabase-compatible shim:
//   roles anon / authenticated / service_role, auth.users, auth.uid(), default grants.
// Applies the repository migrations in order. Never touches any live database.
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

const mig = (name) =>
  process.env.CAMOS_MIGRATIONS_DIR ? readFileSync(join(process.env.CAMOS_MIGRATIONS_DIR, name), 'utf8') : readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8')

const SHIM = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE FUNCTION public.uuid_generate_v4() RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$;
GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
GRANT SELECT ON auth.users TO service_role;
-- Supabase gives these roles broad default privileges; reproduce that so REVOKEs are actually tested.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
`

export async function createDb({ withCatalogSeed = false } = {}) {
  const db = new PGlite()
  await db.exec(SHIM)
  // 001 enables uuid-ossp; the shim above provides uuid_generate_v4() instead.
  await db.exec(mig('001_initial_schema.sql').replace(/CREATE EXTENSION IF NOT EXISTS "uuid-ossp";/, ''))
  await db.exec(mig('002_functions.sql'))
  await db.exec(mig('003_add_weekly_subscriptions.sql').replace(/NOTIFY pgrst, 'reload schema';/, ''))
  await db.exec(mig('004_security_foundation.sql'))
  await db.exec(mig('005_financial_core.sql'))
  await db.exec(mig('008_review_followups.sql'))
  await db.exec(mig('009_approved_reward_rules.sql'))
  if (withCatalogSeed) await db.exec(mig('006_catalog_seed.sql'))
  return db
}

export const uuid = randomUUID

/** Create an auth user + customers profile; returns the id. */
export async function addCustomer(db, name, { credit = 0 } = {}) {
  const id = randomUUID()
  const email = `${name.toLowerCase()}-${id.slice(0, 6)}@example.com`
  await db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, email])
  await db.query('INSERT INTO public.customers (id, name, email, account_credit) VALUES ($1, $2, $3, $4)', [id, name, email, credit])
  if (credit > 0) {
    const { rows } = await db.query(
      "INSERT INTO public.credit_ledger (customer_id, type, amount, reason, idempotency_key) VALUES ($1, 'opening_balance', $2, 'test opening', $3) RETURNING id",
      [id, credit, `opening:${id}`]
    )
    await db.query(
      "INSERT INTO public.credit_lots (customer_id, ledger_id, original_amount, remaining_amount, issued_at, expires_at, source, status) VALUES ($1, $2, $3, $3, now(), now() + interval '90 days', 'opening_balance', 'active')",
      [id, rows[0].id, credit]
    )
  }
  return { id, email, name }
}

export async function addAdmin(db, name = 'Boss') {
  const c = await addCustomer(db, name)
  await db.query("INSERT INTO public.admin_users (user_id, role) VALUES ($1, 'owner')", [c.id])
  return c
}

/** Run fn as a database role, optionally impersonating an auth user (RLS context). */
export async function as(db, role, userId, fn) {
  await db.query(`SET ROLE ${role}`)
  await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [userId || ''])
  try {
    return await fn()
  } finally {
    await db.query('RESET ROLE')
    await db.query("SELECT set_config('request.jwt.claim.sub', '', false)")
  }
}

export async function addProduct(db, { name, price, category = 'main', slug = null, status = 'active' }) {
  const { rows } = await db.query(
    'INSERT INTO public.food_items (name, price, calories, category, status, legacy_slug) VALUES ($1, $2, 500, $3, $4, $5) RETURNING id',
    [name, price, category, status, slug]
  )
  return rows[0].id
}

export const CONFIG = { friend_percent: 10, owner_reward_percent: 20 }

export async function createOrder(db, customerId, args = {}) {
  const {
    items, method = 'cod', coupon = null, deal = null, credit = 0, key = randomUUID() + randomUUID().slice(0, 4),
    address = 'House 1', notes = '', ref = null,
  } = args
  const { rows } = await db.query(
    'SELECT public.create_order_secure($1,$2::jsonb,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) AS r',
    [customerId, JSON.stringify(items), method, coupon, deal, credit, key, address, notes, ref, JSON.stringify(CONFIG)]
  )
  return rows[0].r
}
