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
  adminDeniedAudit: { name: 'admin-denied-audit', limit: 3, windowSeconds: 5 * 60 },
  couponCreate: { name: 'coupon-create', limit: 10, windowSeconds: 60 * 60 },
  couponValidate: { name: 'coupon-validate', limit: 20, windowSeconds: 60 },
  checkout: { name: 'checkout', limit: 5, windowSeconds: 60 },
  proofUpload: { name: 'proof-upload', limit: 10, windowSeconds: 60 * 60 },
  suggest: { name: 'suggest', limit: 10, windowSeconds: 60 * 60 },
  profileWrite: { name: 'profile-write', limit: 30, windowSeconds: 60 * 60 },
  general: { name: 'general', limit: 120, windowSeconds: 60 },
} satisfies Record<string, RateRule>

function cleanIp(raw: string | null): string | null {
  if (!raw) return null
  const candidate = raw.split(',')[0]?.trim() || ''
  if (!candidate || candidate.length > 64 || !/^[0-9a-fA-F:.]+$/.test(candidate)) return null
  return candidate
}

/**
 * Client IP. Forwarding headers are ONLY trusted when running behind Vercel's edge proxy
 * (VERCEL=1, where x-vercel-forwarded-for / x-real-ip are overwritten by the edge) or when
 * TRUST_PROXY_HEADERS=true is explicitly set for a trusted reverse proxy.
 * Prefer edge-overwritten headers over x-forwarded-for to prevent client spoofing.
 */
export function clientIp(request: NextRequest | Request): string {
  const onVercel = process.env.VERCEL === '1'
  const trustedProxy = process.env.TRUST_PROXY_HEADERS === 'true'
  if (!onVercel && !trustedProxy) return 'untrusted-direct'

  if (onVercel) {
    return (
      cleanIp(request.headers.get('x-vercel-forwarded-for')) ||
      cleanIp(request.headers.get('x-real-ip')) ||
      cleanIp(request.headers.get('x-forwarded-for')) ||
      'unknown'
    )
  }
  return cleanIp(request.headers.get('x-real-ip')) || cleanIp(request.headers.get('x-forwarded-for')) || 'unknown'
}

export interface RateResult {
  ok: boolean
  retryAfter: number
  response?: Response
}

interface RateRow {
  allowed: boolean
  remaining?: number
  retry_after: number
}

function parseRateRow(data: unknown): RateRow | null {
  const row = Array.isArray(data) ? data[0] : data
  if (!row || typeof row !== 'object') return null
  const r = row as Record<string, unknown>
  if (typeof r.allowed !== 'boolean') return null
  const retryAfter = Number(r.retry_after)
  if (!Number.isFinite(retryAfter) || retryAfter < 0) return null
  return { allowed: r.allowed, retry_after: retryAfter }
}

/**
 * @param subject    identity component (user id, normalised email hash, or IP)
 * @param failClosed true for financially / security sensitive operations: if the counter store is
 *                   unavailable OR returns a null/empty/malformed decision, the request is
 *                   rejected (503) instead of allowed.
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

    const row = parseRateRow(data)
    if (!row) throw new Error('malformed rate_limit_hit response')

    if (!row.allowed) {
      const retryAfter = row.retry_after > 0 ? Math.ceil(row.retry_after) : rule.windowSeconds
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
