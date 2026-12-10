import 'server-only'
import { NextResponse } from 'next/server'
import { ConfigurationError } from '@/lib/supabase/server'

/**
 * Consistent, non-leaking API errors.
 * Internal details (SQL, provider errors, stack traces) are logged, never returned.
 */
export function apiError(message: string, status: number, extra?: Record<string, unknown>) {
  return NextResponse.json({ error: message, ...extra }, { status, headers: { 'Cache-Control': 'no-store' } })
}

export function jsonNoStore(body: unknown, init?: ResponseInit) {
  return NextResponse.json(body, {
    ...init,
    headers: { 'Cache-Control': 'no-store', ...(init?.headers || {}) },
  })
}

/** Business errors raised by the SQL functions look like "ERR:code[:detail]". */
const DB_ERROR_MAP: Record<string, [number, string]> = {
  empty_cart: [400, 'Your cart is empty.'],
  too_many_items: [400, 'Too many different items in one order.'],
  invalid_quantity: [400, 'One of the item quantities is invalid.'],
  unknown_product: [400, 'An item in your cart is no longer available. Please refresh your cart.'],
  product_unavailable: [409, 'An item in your cart is currently unavailable.'],
  duplicate_line: [400, 'The same item appears more than once in your cart.'],
  invalid_deal: [400, 'This deal is not valid right now.'],
  deal_minimum_not_met: [400, 'Your order does not meet the minimum amount for this deal.'],
  invalid_coupon: [404, 'This coupon code is not valid.'],
  coupon_inactive: [400, 'This coupon is no longer active.'],
  coupon_used: [409, 'This coupon has already been used.'],
  self_redemption_not_allowed: [400, 'You cannot use your own referral coupon. Share it with a friend to earn rewards.'],
  invalid_credit: [400, 'Invalid reward credit amount.'],
  payment_reference_required: [400, 'Please enter your JazzCash transaction ID.'],
  invalid_payment_method: [400, 'Unsupported payment method.'],
  invalid_idempotency_key: [400, 'Invalid checkout request.'],
  idempotency_conflict: [409, 'This checkout was already submitted with different contents. Please refresh and try again.'],
  already_refunded: [409, 'This order has already been refunded.'],
  refund_not_requested: [409, 'A refund must be requested before it can be marked completed.'],
  refund_reference_required: [400, 'Please enter a valid refund transaction reference.'],
  stripe_refund_requires_provider_confirmation: [409, 'Stripe refunds can only be completed upon Stripe confirmation.'],
  use_two_step_refund: [409, 'Refunds require initiation followed by confirmation that funds were returned.'],
  max_proofs_exceeded: [409, 'Too many proof images were already uploaded for this order.'],
  max_active_coupons: [409, 'You already have the maximum number of active referral codes.'],
  no_profile: [409, 'Please complete your profile and try again.'],
  insufficient_credit: [409, 'Not enough reward credit available.'],
  order_not_found: [404, 'Order not found.'],
  amount_mismatch: [409, 'The received amount does not match the order total.'],
  invalid_payment_transition: [409, 'This payment cannot be changed from its current state.'],
  invalid_fulfilment_transition: [409, 'This order cannot move to that status.'],
  use_refund: [409, 'This order is already paid. Use the refund action instead.'],
  not_admin: [403, 'Not authorised.'],
  reason_required: [400, 'A reason of at least 5 characters is required.'],
}

export function mapDbError(error: { message?: string; code?: string } | null | undefined) {
  const message = error?.message || ''
  const match = message.match(/ERR:([a-z_]+)(?::(.*))?/)
  if (match) {
    const [status, text] = DB_ERROR_MAP[match[1]] || [400, 'The request could not be completed.']
    const detail = match[2] ? ` (${match[2].slice(0, 80)})` : ''
    return apiError(text + (match[1] === 'product_unavailable' ? detail : ''), status, { code: match[1] })
  }
  if (error?.code === '23505') {
    return apiError('This request conflicts with an existing record.', 409)
  }
  console.error('[db-error]', error?.code, message.slice(0, 200))
  return apiError('Something went wrong. Please try again.', 500)
}

export function handleUnexpected(err: unknown, context: string) {
  if (err instanceof ConfigurationError) {
    console.error(`[config:${context}]`, err.message)
    return apiError('Service temporarily unavailable.', 503)
  }
  console.error(`[unexpected:${context}]`, err instanceof Error ? err.message : 'unknown error')
  return apiError('Something went wrong. Please try again.', 500)
}

