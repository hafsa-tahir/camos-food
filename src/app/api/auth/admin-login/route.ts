import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES, clientIp } from '@/lib/security/rateLimit'
import { writeAudit } from '@/lib/security/audit'
import {
  ADMIN_SESSION_COOKIE,
  verifyAdminCredentials,
  createAdminSessionToken,
  adminSessionCookieOptions,
} from '@/lib/security/adminSession'

const adminLoginSchema = z
  .object({
    email: z.string().trim().email().max(254),
    password: z.string().min(1).max(256),
  })
  .strict()

/**
 * Server-side administrator unlock:
 *  1. Rate limited by IP and normalized email.
 *  2. Requires an authenticated Supabase Auth user whose immutable `user.id` is an active row in `public.admin_users`.
 *  3. Validates submitted email & password exclusively on the server against ADMIN_EMAIL + ADMIN_SECRET_KEY (timing-safe).
 *  4. Issues a signed, expiring HttpOnly `camos_admin_session` cookie (never stores the raw password).
 */
export async function POST(request: NextRequest) {
  try {
    const ip = clientIp(request)
    const ipLimit = await enforceRateLimit(RATE_RULES.login, `admin-ip:${ip}`, true)
    if (!ipLimit.ok && ipLimit.response) return ipLimit.response

    const parsed = adminLoginSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) {
      return apiError('Please enter a valid email and password.', 400)
    }

    const emailKey = parsed.data.email.toLowerCase()
    const emailLimit = await enforceRateLimit(RATE_RULES.login, `admin-email:${emailKey}`, true)
    if (!emailLimit.ok && emailLimit.response) return emailLimit.response

    const supabase = await createClient()
    const { data: userData, error: userErr } = await supabase.auth.getUser()
    if (userErr || !userData?.user) {
      return apiError('Please sign in to your account first.', 401)
    }
    const user = userData.user

    const service = await createServiceClient()
    const { data: admin, error: adminErr } = await service
      .from('admin_users')
      .select('role, is_active')
      .eq('user_id', user.id)
      .maybeSingle()

    if (adminErr) {
      console.error('[admin-login] admin_users lookup failed:', adminErr.code)
      return apiError('Service temporarily unavailable.', 503)
    }
    if (!admin || !admin.is_active) {
      const auditAllowed = await enforceRateLimit(RATE_RULES.adminDeniedAudit, user.id, false)
      if (auditAllowed.ok) {
        await writeAudit({ actorId: user.id, action: 'admin.login_forbidden', resourceType: 'admin_login' })
      }
      return apiError('Not authorised.', 403)
    }

    if (!verifyAdminCredentials(parsed.data.email, parsed.data.password)) {
      await writeAudit({ actorId: user.id, action: 'admin.login_failed', resourceType: 'admin_login' })
      return apiError('Invalid administrator credentials.', 401)
    }

    const token = createAdminSessionToken(user.id, admin.role)
    if (!token) {
      return apiError('Administrator authentication is not configured.', 503)
    }

    await writeAudit({ actorId: user.id, action: 'admin.login_succeeded', resourceType: 'admin_login' })

    const response = NextResponse.json(
      { ok: true, message: 'Administrator session unlocked.' },
      { headers: { 'Cache-Control': 'no-store' } }
    )
    response.cookies.set(ADMIN_SESSION_COOKIE, token, adminSessionCookieOptions())
    // Clear any legacy cookie if present
    response.cookies.set('admin_key', '', { maxAge: 0, path: '/' })
    return response
  } catch (err) {
    return handleUnexpected(err, 'admin-login')
  }
}
