import 'server-only'
import crypto from 'node:crypto'

/**
 * Server-only signed administrator session cookie helper.
 *
 * Security properties:
 *  - Never stores ADMIN_SECRET_KEY or ADMIN_EMAIL in cookies.
 *  - Cookie contains only `{ sub, role, iat, exp, v }` signed with HMAC-SHA256.
 *  - Signing key is derived from ADMIN_SECRET_KEY + SUPABASE_SERVICE_ROLE_KEY, so rotating
 *    either secret immediately invalidates all existing admin session cookies.
 *  - Always paired with verified Supabase Auth user identity + active `public.admin_users` row.
 */

export const ADMIN_SESSION_COOKIE = 'camos_admin_session'
export const ADMIN_SESSION_TTL_SECONDS = 4 * 60 * 60 // 4 hours
export const ADMIN_RECENT_AUTH_SECONDS = 15 * 60 // 15 minutes for sensitive financial actions

export interface AdminSessionPayload {
  sub: string
  role: string
  iat: number
  exp: number
  v: 1
}

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest()
}

export function timingSafeEqualString(a: string, b: string): boolean {
  return crypto.timingSafeEqual(sha256(a), sha256(b))
}

function getConfiguredAdminCredentials(): { email: string; secret: string } | null {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase() || ''
  const secret = process.env.ADMIN_SECRET_KEY?.trim() || ''
  if (!email || !secret || secret.length < 16) return null
  return { email, secret }
}

function getSigningKey(): Buffer | null {
  const creds = getConfiguredAdminCredentials()
  if (!creds) return null
  const pepper = process.env.SUPABASE_SERVICE_ROLE_KEY || 'camos-local-dev-pepper'
  return crypto.createHmac('sha256', pepper).update(`camos-admin-session-v1:${creds.secret}`).digest()
}

/**
 * Timing-safe server-side verification of ADMIN_EMAIL and ADMIN_SECRET_KEY.
 * Evaluates both comparisons before combining so neither field leaks via timing.
 */
export function verifyAdminCredentials(email: string, password: string): boolean {
  const creds = getConfiguredAdminCredentials()
  if (!creds) return false
  const emailMatch = timingSafeEqualString(email.trim().toLowerCase(), creds.email)
  const secretMatch = timingSafeEqualString(password, creds.secret)
  return emailMatch && secretMatch
}

export function createAdminSessionToken(userId: string, role: string, nowSec = Math.floor(Date.now() / 1000)): string | null {
  const key = getSigningKey()
  if (!key) return null
  const payload: AdminSessionPayload = {
    sub: userId,
    role,
    iat: nowSec,
    exp: nowSec + ADMIN_SESSION_TTL_SECONDS,
    v: 1,
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = crypto.createHmac('sha256', key).update(encoded).digest('base64url')
  return `${encoded}.${sig}`
}

export function verifyAdminSessionToken(
  token: string | undefined,
  expectedUserId: string,
  nowSec = Math.floor(Date.now() / 1000)
): AdminSessionPayload | null {
  if (!token || typeof token !== 'string') return null
  const key = getSigningKey()
  if (!key) return null

  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [encoded, sig] = parts
  if (!encoded || !sig) return null

  const expectedSig = crypto.createHmac('sha256', key).update(encoded).digest('base64url')
  if (!timingSafeEqualString(sig, expectedSig)) return null

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<AdminSessionPayload>
    if (
      parsed.v !== 1 ||
      typeof parsed.sub !== 'string' ||
      typeof parsed.role !== 'string' ||
      typeof parsed.iat !== 'number' ||
      typeof parsed.exp !== 'number'
    ) {
      return null
    }
    if (!timingSafeEqualString(parsed.sub, expectedUserId)) return null
    if (nowSec >= parsed.exp || parsed.iat > nowSec + 60) return null
    return parsed as AdminSessionPayload
  } catch {
    return null
  }
}

export function isRecentAdminAuth(iat: number, nowSec = Math.floor(Date.now() / 1000)): boolean {
  return nowSec - iat >= -60 && nowSec - iat < ADMIN_RECENT_AUTH_SECONDS
}

export function adminSessionCookieOptions(maxAge = ADMIN_SESSION_TTL_SECONDS) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
    maxAge,
  }
}

