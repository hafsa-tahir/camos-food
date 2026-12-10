import { NextRequest } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/security/admin'
import { apiError, jsonNoStore, mapDbError, handleUnexpected } from '@/lib/security/errors'
import { writeAudit } from '@/lib/security/audit'
import { fulfilmentSchema } from '@/lib/validation'

const ORDER_COLUMNS = `
  id, created_at, subtotal, discount_amount, coupon_discount, deal_discount, credit_applied, total,
  status, fulfilment_status, payment_status, payment_method, payment_reference, payment_needs_review,
  delivery_address, notes, customer_id,
  customers(name, email, phone),
  order_items(id, quantity, price_at_order, name_at_order, food_items(name)),
  payment_proofs(count)`

const FILTERABLE = ['pending', 'confirmed', 'preparing', 'delivered', 'cancelled'] // legacy-compatible status filter

export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request, { minRole: 'staff' })
  if (!auth.ok) return auth.response
  try {
    const { searchParams } = request.nextUrl
    const status = searchParams.get('status')
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1)
    const pageSize = Math.min(100, Math.max(1, parseInt(searchParams.get('pageSize') || '50', 10) || 50))
    if (status && !FILTERABLE.includes(status)) return apiError('Invalid status filter.', 400)

    const service = await createServiceClient()
    let query = service
      .from('orders')
      .select(ORDER_COLUMNS, { count: 'exact' })
      .is('archived_at', null)
      .order('created_at', { ascending: false })
      .range((page - 1) * pageSize, page * pageSize - 1)
    if (status) query = query.eq('status', status)

    const { data, error, count } = await query
    if (error) return mapDbError(error)
    return jsonNoStore({ data: data || [], meta: { page, pageSize, total: count ?? 0 } })
  } catch (err) {
    return handleUnexpected(err, 'admin:orders:list')
  }
}

/** Fulfilment status only. Payment status can never be changed here (see /payment). */
export async function PATCH(request: NextRequest) {
  const auth = await requireAdmin(request, { minRole: 'staff' })
  if (!auth.ok) return auth.response
  try {
    const id = request.nextUrl.searchParams.get('id')
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return apiError('Order ID required.', 400)

    const parsed = fulfilmentSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError('Invalid status.', 400)

    const service = await createServiceClient()
    const { data: before } = await service.from('orders').select('fulfilment_status, payment_status').eq('id', id).maybeSingle()
    if (!before) return apiError('Order not found.', 404)

    const { data, error } = await service.rpc('set_fulfilment_status', { p_order: id, p_to: parsed.data.status, p_actor: auth.ctx.userId })
    if (error) return mapDbError(error)

    await writeAudit({
      actorId: auth.ctx.userId, action: 'order.fulfilment_changed', resourceType: 'order', resourceId: id,
      before: { fulfilment_status: before.fulfilment_status }, after: { requested: parsed.data.status },
    })
    return jsonNoStore({ data: { id, status: parsed.data.status, result: data }, message: `Order status updated to ${parsed.data.status}` })
  } catch (err) {
    return handleUnexpected(err, 'admin:orders:update')
  }
}

// No DELETE and no bulk "reset amounts" / "clear history" operations exist on purpose:
// financial records are preserved. Corrections are made through refund / ledger adjustments.
