import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8')

test('French Toast with Chai is priced at PKR 550 in menuData, 006_catalog_seed, and catalog-preflight', () => {
  const menuData = read('src/lib/menuData.ts')
  assert.match(menuData, /id:\s*'camos-french-toast'[\s\S]{0,300}price:\s*550\b/)

  const seed = read('supabase/migrations/006_catalog_seed.sql')
  assert.match(seed, /\('camos-french-toast',\s*'French Toast with Chai',[^)]+,\s*550,\s*380\b/)

  const preflight = read('scripts/catalog-preflight.sql')
  assert.match(preflight, /\('camos-french-toast',\s*'French Toast with Chai',\s*550\)/)
})

test('006_catalog_seed inserts missing catalog items with status = inactive and never overwrites existing prices/statuses', () => {
  const seed = read('supabase/migrations/006_catalog_seed.sql')
  assert.match(
    seed,
    /SELECT v\.slug, v\.name, v\.description, v\.price, v\.calories, v\.protein, v\.carbs, v\.fat, v\.tags, v\.image, v\.category, 'inactive', v\.featured, v\.sort/
  )
  // UPDATE must only assign legacy_slug, never price or status
  const updateBlock = seed.split('INSERT INTO public.food_items')[0]
  assert.match(updateBlock, /SET legacy_slug = m\.slug/)
  assert.doesNotMatch(updateBlock, /SET[\s\S]*\b(price|status)\s*=/i)
})

test('customer-facing menu APIs strictly filter to status = active only', () => {
  const listRoute = read('src/app/api/menu/route.ts')
  assert.match(listRoute, /\.eq\('status',\s*'active'\)/)
  assert.doesNotMatch(listRoute, /\.in\('status',\s*\['active',\s*'inactive'\]\)/)

  const itemRoute = read('src/app/api/menu/[id]/route.ts')
  assert.match(itemRoute, /\.eq\('status',\s*'active'\)/)
  assert.doesNotMatch(itemRoute, /\.in\('status',\s*\['active',\s*'inactive'\]\)/)
})

test('HomepageClient uses authoritative /api/menu active items without static fallback resurrection', () => {
  const home = read('src/app/HomepageClient.tsx')
  assert.doesNotMatch(home, /\bREAL_MENU_ITEMS\b/)
  assert.doesNotMatch(home, /\bWINTER_PLAN_DISHES\b/)
  assert.match(home, /i\.status === 'active'/)
})

test('admin menu API supports viewing and activating inactive items', () => {
  const adminList = read('src/app/api/admin/menu/route.ts')
  assert.match(adminList, /\['active',\s*'inactive',\s*'pending',\s*'rejected'\]/)
  const adminPatch = read('src/app/api/admin/menu/[id]/route.ts')
  assert.match(adminPatch, /export async function PATCH/)
})

