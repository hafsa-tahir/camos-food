import { NextRequest } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/security/admin'
import { apiError, jsonNoStore, mapDbError, handleUnexpected } from '@/lib/security/errors'
import { writeAudit } from '@/lib/security/audit'
import { menuCreateSchema } from '@/lib/validation'

const COLUMNS = 'id, name, description, price, calories, protein_g, carbs_g, fat_g, tags, image_url, category, status, is_featured, sort_order, legacy_slug, created_at, updated_at'

export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request, { minRole: 'administrator' })
  if (!auth.ok) return auth.response
  try {
    const status = request.nextUrl.searchParams.get('status')
    if (status && !['active', 'inactive', 'pending', 'rejected'].includes(status)) return apiError('Invalid status filter.', 400)

    const service = await createServiceClient()
    let query = service.from('food_items').select(COLUMNS).order('sort_order').limit(500)
    if (status) query = query.eq('status', status)
    const { data, error } = await query
    if (error) return mapDbError(error)
    // The database is the single source of truth: no in-code fallback items are merged in.
    return jsonNoStore({ data: data || [] })
  } catch (err) {
    return handleUnexpected(err, 'admin:menu:list')
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireAdmin(request, { minRole: 'administrator' })
  if (!auth.ok) return auth.response
  try {
    const parsed = menuCreateSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message || 'Invalid menu item.', 400)

    const service = await createServiceClient()
    const { data, error } = await service
      .from('food_items')
      .insert({ ...parsed.data, status: parsed.data.status || 'active' })
      .select(COLUMNS)
      .single()
    if (error || !data) return mapDbError(error)

    await writeAudit({ actorId: auth.ctx.userId, action: 'menu.created', resourceType: 'food_item', resourceId: data.id, after: { name: data.name, price: data.price, status: data.status } })
    return jsonNoStore({ data, message: 'Food item created' })
  } catch (err) {
    return handleUnexpected(err, 'admin:menu:create')
  }
}
