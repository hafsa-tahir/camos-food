import { NextRequest } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/security/admin'
import { apiError, jsonNoStore, mapDbError, handleUnexpected } from '@/lib/security/errors'
import { writeAudit } from '@/lib/security/audit'
import { dealCreateSchema, dealUpdateSchema } from '@/lib/validation'

export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request, { minRole: 'administrator' })
  if (!auth.ok) return auth.response
  try {
    const service = await createServiceClient()
    const { data, error } = await service.from('deals').select('*').order('created_at', { ascending: false }).limit(200)
    if (error) return mapDbError(error)
    return jsonNoStore({ data: data || [] })
  } catch (err) {
    return handleUnexpected(err, 'admin:deals:list')
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireAdmin(request, { minRole: 'administrator' })
  if (!auth.ok) return auth.response
  try {
    const parsed = dealCreateSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message || 'Invalid deal.', 400)

    const service = await createServiceClient()
    const { data, error } = await service
      .from('deals')
      .insert({ ...parsed.data, is_active: parsed.data.is_active ?? true })
      .select()
      .single()
    if (error || !data) return mapDbError(error)

    await writeAudit({ actorId: auth.ctx.userId, action: 'deal.created', resourceType: 'deal', resourceId: data.id, after: { title: data.title, type: data.discount_type, value: data.discount_value } })
    return jsonNoStore({ data, message: 'Deal created' })
  } catch (err) {
    return handleUnexpected(err, 'admin:deals:create')
  }
}

export async function PATCH(request: NextRequest) {
  const auth = await requireAdmin(request, { minRole: 'administrator' })
  if (!auth.ok) return auth.response
  try {
    const id = request.nextUrl.searchParams.get('id')
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return apiError('Deal ID required.', 400)

    const parsed = dealUpdateSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message || 'Invalid deal update.', 400)
    if (Object.keys(parsed.data).length === 0) return apiError('No fields to update.', 400)

    const service = await createServiceClient()
    const { data: before } = await service.from('deals').select('title, discount_type, discount_value, is_active').eq('id', id).maybeSingle()
    if (!before) return apiError('Deal not found.', 404)

    const { data, error } = await service.from('deals').update(parsed.data).eq('id', id).select().single()
    if (error || !data) return mapDbError(error)

    await writeAudit({ actorId: auth.ctx.userId, action: 'deal.updated', resourceType: 'deal', resourceId: id, before, after: parsed.data })
    return jsonNoStore({ data, message: 'Deal updated' })
  } catch (err) {
    return handleUnexpected(err, 'admin:deals:update')
  }
}
