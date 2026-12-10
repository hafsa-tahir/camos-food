import { NextRequest } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/security/admin'
import { apiError, jsonNoStore, mapDbError, handleUnexpected } from '@/lib/security/errors'
import { writeAudit } from '@/lib/security/audit'
import { menuUpdateSchema } from '@/lib/validation'

const COLUMNS = 'id, name, description, price, calories, protein_g, carbs_g, fat_g, tags, image_url, category, status, is_featured, sort_order, legacy_slug'
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)

/** Exact id only. The old "guess by name / insert if missing" behaviour is gone. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(request, { minRole: 'administrator' })
  if (!auth.ok) return auth.response
  try {
    const { id } = await params
    if (!isUuid(id)) return apiError('Invalid product id.', 400)

    const parsed = menuUpdateSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message || 'Invalid update.', 400)

    const service = await createServiceClient()
    const { data: before } = await service.from('food_items').select(COLUMNS).eq('id', id).maybeSingle()
    if (!before) return apiError('Product not found.', 404)

    const { data, error } = await service.from('food_items').update(parsed.data).eq('id', id).select(COLUMNS).single()
    if (error || !data) return mapDbError(error)

    const priceChanged = parsed.data.price !== undefined && Number(parsed.data.price) !== Number(before.price)
    await writeAudit({
      actorId: auth.ctx.userId,
      action: priceChanged ? 'menu.price_changed' : 'menu.updated',
      resourceType: 'food_item',
      resourceId: id,
      before: { name: before.name, price: before.price, status: before.status },
      after: { name: data.name, price: data.price, status: data.status },
    })
    return jsonNoStore({ data, message: 'Item updated' })
  } catch (err) {
    return handleUnexpected(err, 'admin:menu:update')
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(request, { minRole: 'administrator' })
  if (!auth.ok) return auth.response
  try {
    const { id } = await params
    if (!isUuid(id)) return apiError('Invalid product id.', 400)

    const service = await createServiceClient()
    const { data: before } = await service.from('food_items').select('id, name, price, status').eq('id', id).maybeSingle()
    if (!before) return apiError('Product not found.', 404)

    // Order history keeps its own name/price snapshot (order_items.*_at_order), so removing a product is safe.
    const { error } = await service.from('food_items').delete().eq('id', id)
    if (error) return mapDbError(error)

    await writeAudit({ actorId: auth.ctx.userId, action: 'menu.deleted', resourceType: 'food_item', resourceId: id, before })
    return jsonNoStore({ message: 'Item deleted' })
  } catch (err) {
    return handleUnexpected(err, 'admin:menu:delete')
  }
}
