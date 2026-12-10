import { NextRequest } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/security/admin'
import { apiError, jsonNoStore, mapDbError, handleUnexpected } from '@/lib/security/errors'
import { writeAudit } from '@/lib/security/audit'
import { paymentActionSchema } from '@/lib/validation'
import { PAYMENT_PROOF_BUCKET } from '@/lib/payments/proof'

const idOk = (id: string) => /^[0-9a-f-]{36}$/i.test(id)

/** Review a JazzCash order: payment details + short-lived signed URLs for the stored proofs. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(request, { minRole: 'staff' })
  if (!auth.ok) return auth.response
  try {
    const { id } = await params
    if (!idOk(id)) return apiError('Order not found.', 404)

    const service = await createServiceClient()
    const { data: order, error: orderError } = await service
      .from('orders')
      .select('id, total, payment_method, payment_status, payment_reference, payment_needs_review')
      .eq('id', id)
      .maybeSingle()
    if (orderError) return mapDbError(orderError)
    if (!order) return apiError('Order not found.', 404)

    const { data: proofs, error: proofError } = await service
      .from('payment_proofs')
      .select('id, storage_path, mime_type, created_at')
      .eq('order_id', id)
      .order('created_at', { ascending: false })
    if (proofError) return mapDbError(proofError) // never show "no proof" when the query merely failed

    const signed = await Promise.all(
      (proofs || []).map(async (p) => {
        const { data } = await service.storage.from(PAYMENT_PROOF_BUCKET).createSignedUrl(p.storage_path, 60) // 60 seconds
        return { id: p.id, created_at: p.created_at, mime_type: p.mime_type, url: data?.signedUrl ?? null }
      })
    )

    const { data: refunds, error: refundError } = await service
      .from('payment_refunds')
      .select('id, provider, expected_amount, confirmed_amount, refund_reference, reason, status, requested_at, completed_at')
      .eq('order_id', id)
      .order('requested_at', { ascending: false })
    if (refundError) return mapDbError(refundError)

    await writeAudit({ actorId: auth.ctx.userId, action: 'payment_proof.viewed', resourceType: 'order', resourceId: id })
    return jsonNoStore({ data: { order, proofs: signed, refunds: refunds || [] } })
  } catch (err) {
    return handleUnexpected(err, 'admin:payment:get')
  }
}

/** verify | reject | refund. Only these actions can change payment state. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(request, { minRole: 'administrator', stepUp: true })
  if (!auth.ok) return auth.response
  try {
    const { id } = await params
    if (!idOk(id)) return apiError('Order not found.', 404)

    const parsed = paymentActionSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message || 'Invalid request.', 400)
    const action = parsed.data

    const service = await createServiceClient()
    const { data: order, error: orderError } = await service
      .from('orders')
      .select('id, total, payment_method, payment_status')
      .eq('id', id)
      .maybeSingle()
    if (orderError) return mapDbError(orderError)
    if (!order) return apiError('Order not found.', 404)
    const before = { payment_status: order.payment_status }

    if (action.action === 'verify') {
      // A screenshot alone is NOT payment. The admin confirms the real received amount.
      if (order.payment_method === 'jazzcash') {
        if (!['proof_submitted', 'under_review'].includes(order.payment_status)) return apiError('No payment proof has been submitted for this order yet.', 409)
        if (action.received_amount === undefined) return apiError('Enter the amount you actually received in JazzCash.', 400)
      }
      if (order.payment_method === 'stripe') return apiError('Card payments are verified automatically by Stripe.', 409)

      const { error } = await service.rpc('settle_order_payment', {
        p_order: id, p_actor: auth.ctx.userId, p_provider_ref: null, p_received: action.received_amount ?? Number(order.total),
      })
      if (error) return mapDbError(error)
      await writeAudit({ actorId: auth.ctx.userId, action: 'payment.verified', resourceType: 'order', resourceId: id, before, after: { payment_status: 'verified', received: action.received_amount ?? null } })
      return jsonNoStore({ message: 'Payment verified.', data: { id, payment_status: 'verified' } })
    }

    if (action.action === 'reject') {
      const { error } = await service.rpc('cancel_order_unpaid', {
        p_order: id, p_actor: auth.ctx.userId, p_reason: action.reason, p_payment_status: 'rejected',
      })
      if (error) return mapDbError(error)
      await writeAudit({ actorId: auth.ctx.userId, action: 'payment.rejected', resourceType: 'order', resourceId: id, before, after: { payment_status: 'rejected', reason: action.reason } })
      return jsonNoStore({ message: 'Payment rejected and order cancelled.', data: { id, payment_status: 'rejected' } })
    }

    if (action.action === 'request_refund') {
      const { data: refundData, error } = await service.rpc('request_refund', {
        p_order: id,
        p_actor: auth.ctx.userId,
        p_reason: action.reason,
        p_expected_amount: action.expected_amount ?? Number(order.total),
      })
      if (error) return mapDbError(error)
      await writeAudit({
        actorId: auth.ctx.userId,
        action: 'payment.refund_requested',
        resourceType: 'order',
        resourceId: id,
        before,
        after: { payment_status: 'refund_pending', reason: action.reason, expected_amount: action.expected_amount ?? Number(order.total) },
      })
      return jsonNoStore({
        message: order.payment_method === 'stripe'
          ? 'Refund requested. Issue the refund in Stripe; this order will be marked refunded once Stripe confirms it.'
          : 'Refund requested. Return the funds to the customer, then confirm refund completion with the reference.',
        data: { id, payment_status: 'refund_pending', refund: refundData },
      })
    }

    // complete_refund: manual confirmation that JazzCash/COD funds were actually returned.
    // Stripe refunds cannot be completed manually here; they complete only via the verified Stripe webhook.
    if (order.payment_method === 'stripe') {
      return apiError('Stripe refunds can only be completed upon Stripe confirmation.', 409)
    }
    if (order.payment_method === 'jazzcash' && (!action.refund_reference || action.refund_reference.trim().length < 4)) {
      return apiError('Please enter the JazzCash refund transaction reference.', 400)
    }
    const { data: completed, error } = await service.rpc('complete_refund', {
      p_order: id,
      p_actor: auth.ctx.userId,
      p_refund_reference: action.refund_reference ?? null,
      p_confirmed_amount: action.confirmed_amount ?? null,
      p_is_provider_webhook: false,
    })
    if (error) return mapDbError(error)
    await writeAudit({
      actorId: auth.ctx.userId,
      action: 'payment.refund_completed',
      resourceType: 'order',
      resourceId: id,
      before,
      after: { payment_status: 'refunded', refund_reference: action.refund_reference ?? null, confirmed_amount: action.confirmed_amount ?? null },
    })
    return jsonNoStore({ message: 'Refund completed. Credit and referral rewards have been adjusted.', data: { id, payment_status: 'refunded', refund: completed } })
  } catch (err) {
    return handleUnexpected(err, 'admin:payment:action')
  }
}

