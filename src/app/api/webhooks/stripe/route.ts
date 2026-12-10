import { NextRequest, NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { createServiceClient } from '@/lib/supabase/server'
import { getStripe, stripeWebhookSecret } from '@/lib/payments/stripe'

/**
 * Stripe webhook.
 *  - Signature is verified against the RAW request body.
 *  - Each provider event id is processed at most once (webhook_events). Retried events after a
 *    partial failure are re-run safely because settlement itself is idempotent.
 *  - An order is only settled after the session id, customer, amount, currency and payment status
 *    all match what we stored when the order was created.
 *  - Reward / subscription / coupon effects happen inside settle_order_payment() only.
 */
export async function POST(request: NextRequest) {
  const stripe = getStripe()
  const secret = stripeWebhookSecret()
  if (!stripe || !secret) return NextResponse.json({ error: 'Stripe is not configured.' }, { status: 503 })

  const signature = request.headers.get('stripe-signature')
  if (!signature) return NextResponse.json({ error: 'Missing signature' }, { status: 400 })

  const rawBody = await request.text() // must be the unmodified body for signature verification

  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, secret)
  } catch {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  const db = await createServiceClient()

  // ---- idempotency gate -------------------------------------------------------------------
  const { error: insertError } = await db
    .from('webhook_events')
    .insert({ provider: 'stripe', event_id: event.id, event_type: event.type, status: 'processing' })

  if (insertError) {
    if (insertError.code !== '23505') {
      console.error('[stripe-webhook] event store failed:', insertError.code)
      return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
    }
    const { data: existing } = await db.from('webhook_events').select('status').eq('provider', 'stripe').eq('event_id', event.id).maybeSingle()
    if (existing && (existing.status === 'processed' || existing.status === 'ignored')) {
      return NextResponse.json({ received: true, duplicate: true })
    }
    await db.from('webhook_events').update({ status: 'processing', safe_error: null }).eq('provider', 'stripe').eq('event_id', event.id)
  }

  const finish = async (status: 'processed' | 'ignored' | 'failed', orderId?: string, safeError?: string) => {
    await db
      .from('webhook_events')
      .update({ status, order_id: orderId ?? null, safe_error: safeError ?? null, processed_at: new Date().toISOString() })
      .eq('provider', 'stripe')
      .eq('event_id', event.id)
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object as Stripe.Checkout.Session
        const orderId = session.metadata?.order_id
        if (!orderId) {
          await finish('ignored', undefined, 'no order metadata')
          return NextResponse.json({ received: true })
        }

        // Delayed payment methods complete the session before the money arrives.
        if (session.payment_status !== 'paid') {
          await finish('ignored', orderId, `payment_status=${session.payment_status}`)
          return NextResponse.json({ received: true })
        }

        const { data: order } = await db
          .from('orders')
          .select('id, customer_id, total, payment_method, stripe_session_id, payment_status')
          .eq('id', orderId)
          .maybeSingle()

        const expectedCents = order ? Math.round(Number(order.total) * 100) : -1
        const valid =
          !!order &&
          order.payment_method === 'stripe' &&
          order.stripe_session_id === session.id &&
          order.customer_id === session.metadata?.user_id &&
          session.amount_total === expectedCents &&
          (session.currency || '').toLowerCase() === 'pkr'

        if (!valid) {
          console.error('[stripe-webhook] verification mismatch for event', event.id)
          await finish('failed', orderId, 'order/session/amount/currency verification failed')
          return NextResponse.json({ received: true, verified: false })
        }

        const { error } = await db.rpc('settle_order_payment', {
          p_order: orderId,
          p_actor: null,
          p_provider_ref: session.id,
          p_received: (session.amount_total ?? 0) / 100,
        })
        if (error) {
          if ((error.message || '').includes('ERR:invalid_payment_transition')) {
            // Money arrived for an order that was already cancelled/expired/refunded. Retrying cannot help;
            // record it so the owner can refund in Stripe manually.
            console.error('[stripe-webhook] payment received for a non-payable order, manual review needed:', event.id)
            await finish('failed', orderId, 'paid_for_non_payable_order: manual refund required')
            return NextResponse.json({ received: true, needs_manual_review: true })
          }
          console.error('[stripe-webhook] settlement failed:', error.code)
          await finish('failed', orderId, 'settlement error')
          return NextResponse.json({ error: 'temporary failure' }, { status: 500 }) // Stripe will retry
        }
        await finish('processed', orderId)
        return NextResponse.json({ received: true })
      }

      case 'checkout.session.expired':
      case 'checkout.session.async_payment_failed': {
        const session = event.data.object as Stripe.Checkout.Session
        const orderId = session.metadata?.order_id
        if (!orderId) {
          await finish('ignored')
          return NextResponse.json({ received: true })
        }
        const { data: order } = await db.from('orders').select('stripe_session_id, payment_status').eq('id', orderId).maybeSingle()
        if (!order || order.stripe_session_id !== session.id) {
          await finish('ignored', orderId, 'session mismatch')
          return NextResponse.json({ received: true })
        }
        if (order.payment_status === 'verified') {
          await finish('ignored', orderId, 'already paid')
          return NextResponse.json({ received: true })
        }
        const failed = event.type === 'checkout.session.async_payment_failed'
        const { error } = await db.rpc('cancel_order_unpaid', {
          p_order: orderId,
          p_actor: null,
          p_reason: failed ? 'Stripe payment failed' : 'Stripe checkout expired',
          p_payment_status: failed ? 'failed' : 'cancelled',
        })
        if (error) {
          await finish('failed', orderId, 'cancellation error')
          return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }
        await finish('processed', orderId)
        return NextResponse.json({ received: true })
      }

      default:
        await finish('ignored')
        return NextResponse.json({ received: true })
    }
  } catch (err) {
    console.error('[stripe-webhook] unexpected:', err instanceof Error ? err.message : 'unknown')
    await finish('failed', undefined, 'unexpected error')
    return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
  }
}
