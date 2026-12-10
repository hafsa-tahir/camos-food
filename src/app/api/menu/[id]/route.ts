import { NextRequest } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { enrichFoodItem } from '@/lib/menuData'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'

const PUBLIC_COLUMNS =
  'id, legacy_slug, name, description, price, calories, protein_g, carbs_g, fat_g, tags, image_url, category, status, is_featured, sort_order, created_at, updated_at'
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Exact id or exact slug. Database only: deleted / disabled products never reappear from in-code data. */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    if (!uuidRe.test(id) && !/^[A-Za-z0-9_-]{1,100}$/.test(id)) return apiError('Item not found', 404)

    const service = await createServiceClient()
    const query = service.from('food_items').select(PUBLIC_COLUMNS).in('status', ['active', 'inactive'])
    const { data, error } = await (uuidRe.test(id) ? query.eq('id', id) : query.eq('legacy_slug', id)).maybeSingle()

    if (error) return apiError('The menu is temporarily unavailable. Please try again shortly.', 503)
    if (!data) return apiError('Item not found', 404)
    return jsonNoStore({ data: enrichFoodItem(data) }, { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60' } })
  } catch (err) {
    return handleUnexpected(err, 'menu:item')
  }
}
