import { NextRequest } from 'next/server'
import { z } from 'zod'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, mapDbError, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES } from '@/lib/security/rateLimit'
import { trustedAppUrl } from '@/lib/security/auth-helpers'
import { rewardConfigForDb } from '@/lib/rewards/config'
import { getStripe } from '@/lib/payments/stripe'
import { normalizePaymentReference } from '@/lib/payments/proof'
import { getDishAvailability } from '@/lib/schedule'

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Strict: unknown keys (e.g. client-supplied price / total / status) are rejected, not ignored.
const orderSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            food_item_id: z.string().min(1).max(100),
            quantity: z.number().int().min(1).max(20),
          })
          .strict()
      )
      .min(1, 'Your cart is empty.')
      .max(30),
    payment_method: z.enum(['cod', 'jazzcash', 'stripe']),
    coupon_code: z.string().trim().min(3).max(20).optional(),
    deal_id: z.string().regex(uuidRe).optional(),
    reward_credit_used: z.number().min(0).max(1_000_000).optional(),
    delivery_address: z.string().trim().min(5, 'Please enter a delivery address.').max(500),
    notes: z.string().trim().max(1000).optional(),
    jazzcash_reference: z.string().max(60).optional(),
    idempotency_key: z.string().min(16).max(100),
  })
  .strict()

/** Old carts stored "subscription-<plan>-<timestamp>"; map that EXACT pattern to the plan slug. */
function canonicalKey(raw: string): string {
  const m = raw.match(/^subscription-(winter_7|diet_5|diet_7|desi_5|desi_7_chicken|desi_7_beef)-\d+$/)
  return m ? `plan-${m[1]}` : raw
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('Please sign in to place an order.', 401)
    const user = userData.user

    let body: unknown
    try {
      body = await request.json()
    } catch {
      return apiError('Invalid request.', 400)
    }
    const parsed = orderSchema.safeParse(body)
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message || 'Invalid order request.', 400)
    const input = parsed.data

    const limited = await enforceRateLimit(RATE_RULES.checkout, user.id)
    if (!limited.ok) return limited.response!

    // Normalise + reject duplicates before touching the database.
    const lines = input.items.map((i) => ({ key: canonicalKey(i.food_item_id), qty: i.quantity }))
    if (new Set(lines.map((l) => l.key)).size !== lines.length) return apiError('The same item appears more than once in your cart.', 400)
    // Keys are either a UUID or a slug; anything else can never match a product (and never reaches a query filter).
    if (lines.some((l) => !uuidRe.test(l.key) && !/^[A-Za-z0-9_-]{1,100}$/.test(l.key))) {
      return apiError('An item in your cart is no longer available. Please refresh your cart.', 400)
    }

    let paymentReference: string | null = null
    if (input.payment_method === 'jazzcash') {
      paymentReference = input.jazzcash_reference ? normalizePaymentReference(input.jazzcash_reference) : null
      if (!paymentReference) return apiError('Please enter a valid JazzCash transaction ID (letters and numbers, 6-40 characters).', 400)
    }

    const stripe = getStripe()
    if (input.payment_method === 'stripe' && !stripe) return apiError('Card payments are currently unavailable. Please choose another payment method.', 503)

    const service = await createServiceClient()

    // Daily-schedule availability (business rule), against EXACT authoritative products only.
    const uuidKeys = lines.map((l) => l.key).filter((k) => uuidRe.test(k))
    const slugKeys = lines.map((l) => l.key).filter((k) => !uuidRe.test(k))
    const { data: products, error: productError } = await service
      .from('food_items')
      .select('id, name, category, status, tags, legacy_slug')
      .or(
        [
          uuidKeys.length ? `id.in.(${uuidKeys.join(',')})` : null,
          slugKeys.length ? `legacy_slug.in.(${slugKeys.map((s) => `"${s.replace(/["\\]/g, '')}"`).join(',')})` : null,
        ]
          .filter(Boolean)
          .join(',')
      )
    if (productError) return mapDbError(productError)
    for (const p of products || []) {
      if (p.category === 'subscription') continue
      const availability = getDishAvailability(p)
      if (!availability.isAvailableToday) {
        return apiError(
          `"${p.name}" is not available today.${availability.cookedOnDay ? ` It is prepared on ${availability.cookedOnDay}s.` : ''} Please update your cart.`,
          409
        )
      }
    }

    // Idempotent profile initialisation for the verified user id (never overwrites).
    const { error: upsertError } = await service
      .from('customers')
      .upsert(
        { id: user.id, email: user.email ?? '', name: String(user.user_metadata?.name || user.email?.split('@')[0] || 'Customer').slice(0, 100) },
        { onConflict: 'id', ignoreDuplicates: true }
      )
    if (upsertError) {
      if (upsertError.code === '23505') {
        return apiError('We found a problem with your account record. Please contact support so we can fix it safely.', 409)
      }
      return mapDbError(upsertError)
    }

    const notes = [input.notes].filter(Boolean).join(' ') // payment metadata is NEVER stored in free-form notes

    const { data: result, error: rpcError } = await service.rpc('create_order_secure', {
      p_customer: user.id,
      p_items: lines.map((l) => ({ key: l.key, qty: l.qty })),
      p_payment_method: input.payment_method,
      p_coupon_code: input.coupon_code ?? null,
      p_deal_id: input.deal_id ?? null,
      p_credit_requested: input.reward_credit_used ?? 0,
      p_idempotency_key: input.idempotency_key,
      p_address: input.delivery_address,
      p_notes: notes || null,
      p_payment_reference: paymentReference,
      p_config: rewardConfigForDb(),
    })
    if (rpcError) return mapDbError(rpcError)

    const order = result as {
      order_id: string; subtotal: number; discount: number; credit_applied: number; total: number
      payment_method: string; payment_status: string; replayed: boolean
    }

    let checkoutUrl: string | null = null
    if (order.payment_method === 'stripe' && Number(order.total) > 0 && stripe) {
      try {
        const appUrl = trustedAppUrl()
        const { data: row, error: rowError } = await service
          .from('orders')
          .select('stripe_session_id')
          .eq('id', order.order_id)
          .maybeSingle()
        if (rowError || !row) throw new Error(`order_lookup_failed:${rowError?.code || 'missing'}`)

        if (row.stripe_session_id) {
          const existing = await stripe.checkout.sessions.retrieve(row.stripe_session_id)
          checkoutUrl = existing.status === 'open' ? existing.url : null
        } else {
          const session = await stripe.checkout.sessions.create({
            mode: 'payment',
            payment_method_types: ['card'],
            customer_email: user.email ?? undefined,
            client_reference_id: order.order_id,
            metadata: { order_id: order.order_id, user_id: user.id },
            line_items: [
              {
                quantity: 1,
                price_data: {
                  currency: 'pkr',
                  unit_amount: Math.round(Number(order.total) * 100),
                  product_data: { name: `Camo's Foods order #${order.order_id.slice(0, 8)}` },
                },
              },
            ],
            success_url: `${appUrl}/orders?checkout=pending`,
            cancel_url: `${appUrl}/cart`,
          }, { idempotencyKey: `camos-order-${order.order_id}` }) // concurrent retries cannot create two sessions

          // Persist session ID and transaction row BEFORE returning checkoutUrl; if persistence fails,
          // the webhook would later reject the payment as mismatched, so we must fail and compensate.
          const { error: saveSessionError } = await service
            .from('orders')
            .update({ stripe_session_id: session.id })
            .eq('id', order.order_id)
          if (saveSessionError) throw new Error(`save_stripe_session_failed:${saveSessionError.code}`)

          const { error: txError } = await service.from('payment_transactions').insert({
            order_id: order.order_id, provider: 'stripe', provider_ref: session.id, amount_expected: order.total, currency: 'PKR', status: 'pending',
          })
          if (txError && txError.code !== '23505') throw new Error(`insert_payment_tx_failed:${txError.code}`)

          checkoutUrl = session.url
        }
      } catch (stripeError) {
        console.error('[orders] stripe session failed:', stripeError instanceof Error ? stripeError.message : 'unknown')
        // Do not leave an unpayable order holding a coupon or credit.
        const { error: cancelError } = await service.rpc('cancel_order_unpaid', {
          p_order: order.order_id,
          p_actor: null,
          p_reason: 'Stripe session could not be created or saved',
          p_payment_status: 'failed',
        })
        if (cancelError) {
          console.error('[orders] CRITICAL: failed to cancel order after stripe failure:', order.order_id, cancelError.code)
        }
        return apiError('Card payment could not be started. Please try again or choose another payment method.', 502)
      }
    }

    return jsonNoStore({
      data: {
        order_id: order.order_id,
        subtotal: order.subtotal,
        discount_amount: order.discount,
        credit_applied: order.credit_applied,
        total: order.total,
        payment_method: order.payment_method,
        payment_status: order.payment_status,
        requires_proof: order.payment_method === 'jazzcash' && Number(order.total) > 0,
        checkout_url: checkoutUrl,
        replayed: order.replayed,
      },
    })
  } catch (err) {
    return handleUnexpected(err, 'orders:create')
  }
}

const ORDER_COLUMNS =
  'id, created_at, subtotal, discount_amount, total, credit_applied, status, fulfilment_status, payment_status, payment_method, delivery_address, notes, order_items(id, quantity, price_at_order, name_at_order, food_items(name, image_url))'

/** Own orders only: RLS on the user-scoped client + the verified id. No e-mail based ownership expansion. */
export async function GET() {
  try {
    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('Unauthorized', 401)

    const { data, error } = await supabase
      .from('orders')
      .select(ORDER_COLUMNS)
      .eq('customer_id', userData.user.id)
      .order('created_at', { ascending: false })
      .limit(100)
    if (error) return mapDbError(error)
    return jsonNoStore({ data: data || [] })
  } catch (err) {
    return handleUnexpected(err, 'orders:list')
  }
}
