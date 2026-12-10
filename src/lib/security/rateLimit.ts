import 'server-only'
import type { NextRequest } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { apiError } from '@/lib/security/errors'

/**
 * PostgreSQL-backed rate limiting (rate_limit_hit() in 004_security_foundation.sql).
 * Works across serverless instances because the counter lives in the database.
 */

export interface RateRule {
  /** logical bucket name, e.g. "login" */
  name: string
  limit: number
  windowSeconds: number
}

/** Starting values proposed in the security brief. Tune via this single table. */
export const RATE_RULES = {
  login: { name: 'login', limit: 5, windowSeconds: 15 * 60 },
  signup: { name: 'signup', limit: 5, windowSeconds: 60 * 60 },
  recover: { name: 'recover', limit: 3, windowSeconds: 60 * 60 },
  resend: { name: 'resend', limit: 3, windowSeconds: 60 * 60 },
  adminAccess: { name: 'admin-access', limit: 30, windowSeconds: 60 },
  couponCreate: { name: 'coupon-create', limit: 10, windowSeconds: 60 * 60 },
  couponValidate: { name: 'coupon-validate', limit: 20, windowSeconds: 60 },
  checkout: { name: 'checkout', limit: 5, windowSeconds: 60 },
  proofUpload: { name: 'proof-upload', limit: 10, windowSeconds: 60 * 60 },
  suggest: { name: 'suggest', limit: 10, windowSeconds: 60 * 60 },
  profileWrite: { name: 'profile-write', limit: 30, windowSeconds: 60 * 60 },
  general: { name: 'general', limit: 120, windowSeconds: 60 },
} satisfies Record<string, RateRule>

/**
 * Client IP. Forwarding headers are only trusted when running behind a proxy that overwrites
 * them (Vercel) or when TRUST_PROXY_HEADERS=true is set explicitly. Otherwise a client could
 * rotate a spoofed header to dodge limits, so we fall back to a shared bucket.
 */
export function clientIp(request: NextRequest | Request): string {
  const trusted = process.env.VERCEL === '1' || process.env.TRUST_PROXY_HEADERS === 'true'
  if (!trusted) return 'untrusted-direct'
  const fwd = request.headers.get('x-forwarded-for')
  const first = fwd?.split(',')[0]?.trim()
  return first || request.headers.get('x-real-ip') || 'unknown'
}

export interface RateResult {
  ok: boolean
  retryAfter: number
  response?: Response
}

/**
 * @param subject  identity component (user id, normalised email hash, or IP)
 * @param failClosed true for financially / security sensitive operations: if the counter store is
 *                   unavailable the request is rejected (503) instead of allowed.
 */
export async function enforceRateLimit(rule: RateRule, subject: string, failClosed = true): Promise<RateResult> {
  const key = `${rule.name}:${subject}`.slice(0, 300)
  try {
    const supabase = await createServiceClient()
    const { data, error } = await supabase.rpc('rate_limit_hit', {
      p_key: key,
      p_limit: rule.limit,
      p_window_seconds: rule.windowSeconds,
    })
    if (error) throw new Error(error.message)
    const row = Array.isArray(data) ? data[0] : data
    if (row && row.allowed === false) {
      const retryAfter = Number(row.retry_after) || rule.windowSeconds
      const response = apiError('Too many requests. Please wait and try again.', 429, { retry_after: retryAfter })
      response.headers.set('Retry-After', String(retryAfter))
      return { ok: false, retryAfter, response }
    }
    return { ok: true, retryAfter: 0 }
  } catch (err) {
    console.error('[rate-limit] store unavailable:', err instanceof Error ? err.message : 'unknown')
    if (failClosed) {
      return { ok: false, retryAfter: 30, response: apiError('Service temporarily unavailable. Please try again shortly.', 503) }
    }
    return { ok: true, retryAfter: 0 }
  }
}

