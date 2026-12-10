import { NextRequest } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/security/admin'
import { apiError, jsonNoStore, mapDbError, handleUnexpected } from '@/lib/security/errors'
import { writeAudit } from '@/lib/security/audit'
import { subscriptionCreateSchema, subscriptionUpdateSchema } from '@/lib/validation'

const COLUMNS = 'id, user_name, phone, email, package_plan, status, start_date, end_date, notes, customer_id, order_id, plan_slug, source, created_at, updated_at'
const isUuid = (v: string | null): v is string => !!v && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)

/** Real subscription rows only. Nothing is "derived" from order totals or names any more. */
export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request, { minRole: 'staff' })
  if (!auth.ok) return auth.response
  try {
    const page = Math.max(1, parseInt(request.nextUrl.searchParams.get('page') || '1', 10) || 1)
    const pageSize = Math.min(100, Math.max(1, parseInt(request.nextUrl.searchParams.get('pageSize') || '50', 10) || 50))
    const service = await createServiceClient()
    const { data, error, count } = await service
      .from('weekly_subscriptions')
      .select(COLUMNS, { count: 'exact' })
      .order('created_at', { ascending: false })
      .range((page - 1) * pageSize, page * pageSize - 1)
    if (error) return mapDbError(error)
    return jsonNoStore({ data: data || [], meta: { page, pageSize, total: count ?? 0 } })
  } catch (err) {
    return handleUnexpected(err, 'admin:subs:list')
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireAdmin(request, { minRole: 'administrator' })
  if (!auth.ok) return auth.response
  try {
    const parsed = subscriptionCreateSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message || 'Invalid subscriber.', 400)
    const { reason, customer_id, ...fields } = parsed.data

    const service = await createServiceClient()
    if (customer_id) {
      const { data: c } = await service.from('customers').select('id').eq('id', customer_id).maybeSingle()
      if (!c) return apiError('Customer not found.', 404)
    }

    const { data, error } = await service
      .from('weekly_subscriptions')
      .insert({
        ...fields,
        customer_id: customer_id ?? null,
        status: 'active',
        source: 'admin_manual',
        start_date: fields.start_date || new Date().toISOString().split('T')[0],
        notes: [fields.notes, `Manual: ${reason}`].filter(Boolean).join(' | '),
      })
      .select(COLUMNS)
      .single()
    if (error || !data) return mapDbError(error) // a failed insert is reported as a failure, never faked

    await writeAudit({ actorId: auth.ctx.userId, action: 'subscription.manual_created', resourceType: 'subscription', resourceId: data.id, after: { plan: data.package_plan, reason } })
    return jsonNoStore({ data, message: 'Subscriber added successfully' })
  } catch (err) {
    return handleUnexpected(err, 'admin:subs:create')
  }
}

export async function PATCH(request: NextRequest) {
  const auth = await requireAdmin(request, { minRole: 'administrator' })
  if (!auth.ok) return auth.response
  try {
    const id = request.nextUrl.searchParams.get('id')
    if (!isUuid(id)) return apiError('Subscription ID required.', 400)

    const parsed = subscriptionUpdateSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message || 'A valid status and reason are required.', 400)

    const service = await createServiceClient()
    const { data: before } = await service.from('weekly_subscriptions').select('status').eq('id', id).maybeSingle()
    if (!before) return apiError('Subscription not found.', 404)

    const { data, error } = await service.from('weekly_subscriptions').update({ status: parsed.data.status }).eq('id', id).select(COLUMNS).single()
    if (error || !data) return mapDbError(error)

    await writeAudit({ actorId: auth.ctx.userId, action: 'subscription.status_changed', resourceType: 'subscription', resourceId: id, before, after: { status: data.status, reason: parsed.data.reason } })
    return jsonNoStore({ data, message: 'Subscription status updated' })
  } catch (err) {
    return handleUnexpected(err, 'admin:subs:update')
  }
}

/** DELETE cancels (history is kept). */
export async function DELETE(request: NextRequest) {
  const auth = await requireAdmin(request, { minRole: 'administrator' })
  if (!auth.ok) return auth.response
  try {
    const id = request.nextUrl.searchParams.get('id')
    if (!isUuid(id)) return apiError('Subscription ID required.', 400)

    const service = await createServiceClient()
    const { data, error } = await service.from('weekly_subscriptions').update({ status: 'cancelled' }).eq('id', id).select('id')
    if (error) return mapDbError(error)
    if (!data || data.length === 0) return apiError('Subscription not found.', 404)

    await writeAudit({ actorId: auth.ctx.userId, action: 'subscription.cancelled', resourceType: 'subscription', resourceId: id })
    return jsonNoStore({ message: 'Subscription cancelled' })
  } catch (err) {
    return handleUnexpected(err, 'admin:subs:delete')
  }
}
