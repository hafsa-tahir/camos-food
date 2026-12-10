import { NextRequest } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { enrichFoodItem } from '@/lib/menuData'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'

// Public, least-privilege menu data. Only fields meant for customers are selected; pending / rejected
// suggestions and internal metadata are never returned. The database is authoritative: if it cannot
// be read we return 503 instead of falling back to stale in-code items (which could resurrect disabled
// or deleted products or show outdated prices).
const PUBLIC_COLUMNS =
  'id, legacy_slug, name, description, price, calories, protein_g, carbs_g, fat_g, tags, image_url, category, status, is_featured, sort_order, created_at, updated_at'

const CATEGORY_RE = /^[a-z][a-z_]{1,29}$/

export async function GET(request: NextRequest) {
  try {
    const sp = request.nextUrl.searchParams
    const category = sp.get('category')
    const search = sp.get('search')?.trim().slice(0, 60)
    const featured = sp.get('featured')
    const tags = sp.get('tags')?.split(',').map((t) => t.trim()).filter((t) => /^[\w\s-]{1,40}$/.test(t)).slice(0, 10)
    const minCalories = sp.get('min_calories')
    const maxCalories = sp.get('max_calories')

    if (category && category !== 'all' && !CATEGORY_RE.test(category)) return apiError('Invalid category.', 400)
    if ((minCalories && !/^\d{1,5}$/.test(minCalories)) || (maxCalories && !/^\d{1,5}$/.test(maxCalories))) return apiError('Invalid calorie filter.', 400)

    const service = await createServiceClient()
    let query = service
      .from('food_items')
      .select(PUBLIC_COLUMNS)
      .eq('status', 'active') // only active items are customer-facing; inactive/pending/rejected never public
      .order('sort_order', { ascending: true })
      .limit(500)

    if (category && category !== 'all') query = query.eq('category', category)
    if (tags && tags.length) query = query.overlaps('tags', tags)
    if (minCalories) query = query.gte('calories', parseInt(minCalories, 10))
    if (maxCalories) query = query.lte('calories', parseInt(maxCalories, 10))
    if (search) query = query.ilike('name', `%${search.replace(/[%_\\]/g, '')}%`)
    if (featured === 'true') query = query.eq('is_featured', true)

    const { data, error } = await query
    if (error) {
      console.error('[menu] database read failed:', error.code)
      return apiError('The menu is temporarily unavailable. Please try again shortly.', 503)
    }

    const rows = data || []
    const isPlan = (i: { category?: string | null; tags?: string[] | null }) => i.category === 'subscription' || (i.tags || []).includes('subscription')
    const items = rows.filter((i) => !isPlan(i)).map(enrichFoodItem)
    const plans = rows.filter((i) => isPlan(i) && i.status === 'active')

    const { data: deals } = await service
      .from('deals')
      .select('id, title, description, discount_type, discount_value, applies_to, item_id, category, min_order_amount, max_discount_amount, image_url, starts_at, ends_at')
      .eq('is_active', true)
      .or('ends_at.is.null,ends_at.gt.now()')

    return jsonNoStore(
      { data: { items, plans, deals: deals || [] } },
      // Genuinely public data: short shared cache keeps the database load low; admin edits appear within ~30s.
      { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60' } }
    )
  } catch (err) {
    return handleUnexpected(err, 'menu:list')
  }
}
