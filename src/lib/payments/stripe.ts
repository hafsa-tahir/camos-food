import 'server-only'
import Stripe from 'stripe'

/**
 * Stripe is OPTIONAL. If it is not configured, card payments are simply unavailable;
 * JazzCash and Cash on Delivery keep working. Never instantiate with a missing key.
 */
let cached: Stripe | null | undefined

export function getStripe(): Stripe | null {
  if (cached !== undefined) return cached
  const key = process.env.STRIPE_SECRET_KEY
  cached = key && key.startsWith('sk_') && !key.includes('your_stripe') ? new Stripe(key, { apiVersion: '2026-08-26.dahlia' }) : null
  return cached
}

export function stripeWebhookSecret(): string | null {
  const secret = process.env.STRIPE_WEBHOOK_SECRET
  return secret && secret.startsWith('whsec_') && !secret.includes('your_stripe') ? secret : null
}

