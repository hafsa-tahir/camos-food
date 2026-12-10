import 'server-only'
import { cookies } from 'next/headers'
import type { NextRequest } from 'next/server'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES } from '@/lib/security/rateLimit'
import { writeAudit } from '@/lib/security/audit'
import {
  ADMIN_SESSION_COOKIE,
  verifyAdminSessionToken,
  isRecentAdminAuth,
} from '@/lib/security/adminSession'

/**
 * Administrator authorization:
 *  1. Verified, immutable Supabase Auth user id (`supabase.auth.getUser()`).
 *  2. Active row in `public.admin_users` matching that exact `user_id`.
 *  3. Valid, signed, non-expired `camos_admin_session` HttpOnly cookie bound to that `user_id`,
 *     issued only after server-side verification of ADMIN_EMAIL + ADMIN_SECRET_KEY.
 *
 * Sensitive financial actions (`stepUp: true`) additionally require that the signed
 * admin password verification occurred within the last 15 minutes.
 */

export type AdminRole = 'owner' | 'administrator' | 'staff'
const ROLE_RANK: Record<AdminRole, number> = { staff: 1, administrator: 2, owner: 3 }

export interface AdminContext {
  userId: string
  role: AdminRole
  verifiedAt: number
}

export type AdminCheck =
  | { status: 'ok'; ctx: AdminContext }
  | { status: 'unauthenticated' }
  | { status: 'forbidden' }
  | { status: 'reauth_required'; userId: string; role: AdminRole }
  | { status: 'error' }

export async function checkAdmin(): Promise<AdminCheck> {
  try {
    const supabase = await createClient()
    // getUser() validates the token with the Supabase Auth server (unlike getSession()).
    const { data: userData, error: userError } = await supabase.auth.getUser()
    if (userError || !userData?.user) return { status: 'unauthenticated' }
    const user = userData.user

    const service = await createServiceClient()
    const { data: admin, error } = await service
      .from('admin_users')
      .select('role, is_active')
      .eq('user_id', user.id)
      .maybeSingle()

    if (error) {
      console.error('[admin-auth] admin_users lookup failed:', error.code)
      return { status: 'error' }
    }
    if (!admin || !admin.is_active) {
      // Throttle repeated unauthorized audit entries per user (3 per 5 min) so a non-admin
      // cannot flood the append-only admin_audit_logs table while still recording bursts.
      const auditAllowed = await enforceRateLimit(RATE_RULES.adminDeniedAudit, user.id, false)
      if (auditAllowed.ok) {
        await writeAudit({ actorId: user.id, action: 'admin.access_denied', resourceType: 'admin_area' })
      }
      return { status: 'forbidden' }
    }

    const cookieStore = await cookies()
    const rawCookie = cookieStore.get(ADMIN_SESSION_COOKIE)?.value
    const session = verifyAdminSessionToken(rawCookie, user.id)
    if (!session) {
      return { status: 'reauth_required', userId: user.id, role: admin.role as AdminRole }
    }

    return {
      status: 'ok',
      ctx: { userId: user.id, role: admin.role as AdminRole, verifiedAt: session.iat },
    }
  } catch (err) {
    console.error('[admin-auth] unexpected:', err instanceof Error ? err.message : 'unknown')
    return { status: 'error' }
  }
}

export type RequireAdminResult =
  | { ok: true; ctx: AdminContext }
  | { ok: false; response: Response }

interface RequireOptions {
  /** minimum role (default: administrator) */
  minRole?: AdminRole
  /** require admin password verification within the last 15 minutes (refunds, credits, financial actions) */
  stepUp?: boolean
}

/**
 * Call at the TOP of every /api/admin/* handler, before touching any data or creating
 * a service-role client for the operation.
 */
export async function requireAdmin(request: NextRequest | Request, options: RequireOptions = {}): Promise<RequireAdminResult> {
  const minRole = options.minRole ?? 'administrator'
  const check = await checkAdmin()

  if (check.status === 'unauthenticated') return { ok: false, response: apiError('Authentication required.', 401) }
  if (check.status === 'reauth_required') {
    return { ok: false, response: apiError('Administrator verification required.', 401, { code: 'admin_login_required' }) }
  }
  if (check.status === 'forbidden') return { ok: false, response: apiError('Not authorised.', 403) }
  if (check.status === 'error') return { ok: false, response: apiError('Service temporarily unavailable.', 503) }

  if (ROLE_RANK[check.ctx.role] < ROLE_RANK[minRole]) {
    await writeAudit({ actorId: check.ctx.userId, action: 'admin.insufficient_role', resourceType: new URL(request.url).pathname })
    return { ok: false, response: apiError('Not authorised.', 403) }
  }

  const limited = await enforceRateLimit(RATE_RULES.adminAccess, `${check.ctx.userId}`, false)
  if (!limited.ok && limited.response) return { ok: false, response: limited.response }

  if (options.stepUp && !isRecentAdminAuth(check.ctx.verifiedAt)) {
    return {
      ok: false,
      response: apiError('Please re-enter your admin password to confirm this sensitive action.', 401, { code: 'step_up_required' }),
    }
  }

  return { ok: true, ctx: check.ctx }
}
