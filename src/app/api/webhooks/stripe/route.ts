import { NextRequest, NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { createServiceClient } from '@/lib/supabase/server'
import { getStripe, stripeWebhookSecret } from '@/lib/payments/stripe'

/**
 * Stripe webhook.
 *  - Signature is verified against the RAW request body.
 *  - Concurrent delivery and crash recovery are handled atomically via claim_webhook_event().
 *  - Every Supabase database result is checked: temporary DB failures return 500 so Stripe retries
 *    safely (never misclassified as an invalid payment or acknowledged as processed).
 *  - Settlement happens only inside settle_order_payment() after session/customer/amount/currency match.
 *  - Refunds complete only upon provider confirmation (charge.refunded -> complete_refund).
 */
export async function POST(request: NextRequest) {
  const stripe = getStripe()
  const secret = stripeWebhookSecret()
  if (!stripe || !secret) return NextResponse.json({ error: 'Stripe is not configured.' }, { status: 503 })

  const signature = request.headers.get('stripe-signature')
  if (!signature) return NextResponse.json({ error: 'Missing signature' }, { status: 400 })

  const rawBody = await request.text() // unmodified raw body required for signature verification

  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, secret)
  } catch {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  let db: Awaited<ReturnType<typeof createServiceClient>>
  try {
    db = await createServiceClient()
  } catch (err) {
    console.error('[stripe-webhook] db client failed:', err instanceof Error ? err.message : 'unknown')
    return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
  }

  // ---- atomic idempotency + concurrency gate ----------------------------------------------
  const { data: claim, error: claimError } = await db.rpc('claim_webhook_event', {
    p_provider: 'stripe',
    p_event_id: event.id,
    p_event_type: event.type,
    p_stale_seconds: 300,
  })
  if (claimError || typeof claim !== 'string') {
    console.error('[stripe-webhook] event claim failed:', claimError?.code || 'invalid_claim')
    return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
  }
  if (claim === 'duplicate') {
    return NextResponse.json({ received: true, duplicate: true })
  }
  if (claim === 'in_progress') {
    // Another worker is currently processing this exact event: ask Stripe to retry shortly.
    return NextResponse.json({ error: 'Event processing in progress' }, { status: 503 })
  }

  const finish = async (status: 'processed' | 'ignored' | 'failed', orderId?: string, safeError?: string): Promise<boolean> => {
    const { error } = await db
      .from('webhook_events')
      .update({ status, order_id: orderId ?? null, safe_error: safeError ?? null, processed_at: new Date().toISOString() })
      .eq('provider', 'stripe')
      .eq('event_id', event.id)
    if (error) {
      console.error('[stripe-webhook] failed to update webhook_events status:', error.code)
      return false
    }
    return true
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object as Stripe.Checkout.Session
        const orderId = session.metadata?.order_id
        if (!orderId) {
          const ok = await finish('ignored', undefined, 'no order metadata')
          return ok ? NextResponse.json({ received: true }) : NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }

        // Delayed payment methods complete the session before the money arrives.
        if (session.payment_status !== 'paid') {
          const ok = await finish('ignored', orderId, `payment_status=${session.payment_status}`)
          return ok ? NextResponse.json({ received: true }) : NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }

        const { data: order, error: orderError } = await db
          .from('orders')
          .select('id, customer_id, total, payment_method, stripe_session_id, payment_status')
          .eq('id', orderId)
          .maybeSingle()

        if (orderError) {
          console.error('[stripe-webhook] order lookup failed:', orderError.code)
          await finish('failed', orderId, 'temporary order lookup error')
          return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }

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

        // Store payment_intent if present (helps correlate future charge.refunded events).
        if (typeof session.payment_intent === 'string' && session.payment_intent) {
          const { error: piError } = await db
            .from('orders')
            .update({ stripe_payment_intent_id: session.payment_intent })
            .eq('id', orderId)
          if (piError) {
            console.error('[stripe-webhook] failed to save payment_intent:', piError.code)
            await finish('failed', orderId, 'failed to record payment intent')
            return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
          }
        }

        const { error: settleError } = await db.rpc('settle_order_payment', {
          p_order: orderId,
          p_actor: null,
          p_provider_ref: session.id,
          p_received: (session.amount_total ?? 0) / 100,
        })
        if (settleError) {
          if ((settleError.message || '').includes('ERR:invalid_payment_transition')) {
            console.error('[stripe-webhook] payment received for a non-payable order, manual review needed:', event.id)
            const ok = await finish('failed', orderId, 'paid_for_non_payable_order: manual refund required')
            return ok
              ? NextResponse.json({ received: true, needs_manual_review: true })
              : NextResponse.json({ error: 'temporary failure' }, { status: 500 })
          }
          console.error('[stripe-webhook] settlement failed:', settleError.code)
          await finish('failed', orderId, 'settlement error')
          return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }

        const ok = await finish('processed', orderId)
        if (!ok) return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        return NextResponse.json({ received: true })
      }

      case 'checkout.session.expired':
      case 'checkout.session.async_payment_failed': {
        const session = event.data.object as Stripe.Checkout.Session
        const orderId = session.metadata?.order_id
        if (!orderId) {
          const ok = await finish('ignored')
          return ok ? NextResponse.json({ received: true }) : NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }

        const { data: order, error: orderError } = await db
          .from('orders')
          .select('stripe_session_id, payment_status')
          .eq('id', orderId)
          .maybeSingle()

        if (orderError) {
          console.error('[stripe-webhook] order lookup failed on expiry:', orderError.code)
          await finish('failed', orderId, 'temporary order lookup error')
          return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }
        if (!order || order.stripe_session_id !== session.id) {
          const ok = await finish('ignored', orderId, 'session mismatch')
          return ok ? NextResponse.json({ received: true }) : NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }
        if (order.payment_status === 'verified') {
          const ok = await finish('ignored', orderId, 'already paid')
          return ok ? NextResponse.json({ received: true }) : NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }

        const failed = event.type === 'checkout.session.async_payment_failed'
        const { error: cancelError } = await db.rpc('cancel_order_unpaid', {
          p_order: orderId,
          p_actor: null,
          p_reason: failed ? 'Stripe payment failed' : 'Stripe checkout expired',
          p_payment_status: failed ? 'failed' : 'cancelled',
        })
        if (cancelError) {
          console.error('[stripe-webhook] cancel_order_unpaid failed:', cancelError.code)
          await finish('failed', orderId, 'cancellation error')
          return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }

        const ok = await finish('processed', orderId)
        if (!ok) return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        return NextResponse.json({ received: true })
      }

      case 'charge.refunded': {
        const charge = event.data.object as Stripe.Charge
        const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : null
        const metaOrderId = charge.metadata?.order_id || null
        if (!paymentIntentId && !metaOrderId) {
          const ok = await finish('ignored', undefined, 'no order correlation on refunded charge')
          return ok ? NextResponse.json({ received: true }) : NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }

        const query = db.from('orders').select('id, total, payment_method, payment_status')
        const { data: order, error: orderError } = await (metaOrderId
          ? query.eq('id', metaOrderId)
          : query.eq('stripe_payment_intent_id', paymentIntentId!)
        ).maybeSingle()

        if (orderError) {
          console.error('[stripe-webhook] order lookup failed on charge.refunded:', orderError.code)
          await finish('failed', metaOrderId ?? undefined, 'temporary order lookup error')
          return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }
        if (!order || order.payment_method !== 'stripe') {
          const ok = await finish('ignored', metaOrderId ?? undefined, 'order not found or non-stripe')
          return ok ? NextResponse.json({ received: true }) : NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }

        const refundedAmount = typeof charge.amount_refunded === 'number' ? charge.amount_refunded / 100 : Number(order.total)
        const { error: refundError } = await db.rpc('complete_refund', {
          p_order: order.id,
          p_actor: null,
          p_refund_reference: charge.id,
          p_confirmed_amount: refundedAmount,
          p_is_provider_webhook: true,
        })
        if (refundError) {
          console.error('[stripe-webhook] complete_refund failed:', refundError.code)
          await finish('failed', order.id, 'refund completion error')
          return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        }

        const ok = await finish('processed', order.id)
        if (!ok) return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
        return NextResponse.json({ received: true })
      }

      default: {
        const ok = await finish('ignored')
        return ok ? NextResponse.json({ received: true }) : NextResponse.json({ error: 'temporary failure' }, { status: 500 })
      }
    }
  } catch (err) {
    console.error('[stripe-webhook] unexpected:', err instanceof Error ? err.message : 'unknown')
    await finish('failed', undefined, 'unexpected error')
    return NextResponse.json({ error: 'temporary failure' }, { status: 500 })
  }
}
