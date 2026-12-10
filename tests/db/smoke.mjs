import { createDb } from './harness.mjs'
const t = Date.now()
try {
  const db = await createDb({ withCatalogSeed: true })
  const { rows } = await db.query('SELECT count(*)::int AS n, count(legacy_slug)::int AS slugged FROM public.food_items')
  console.log('OK migrations applied.', rows[0], `${Date.now() - t}ms`)
} catch (e) {
  console.error('MIGRATION FAILED:', e.message, e.position ? `(pos ${e.position})` : '')
  process.exit(1)
}

