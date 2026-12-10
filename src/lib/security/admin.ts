import 'server-only'
import type { NextRequest } from 'next/server'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES } from '@/lib/security/rateLimit'
import { writeAudit } from '@/lib/security/audit'

/**
 * Administrator authorization. The ONLY source of truth is the `admin_users` table,
 * keyed by the verified, immutable Supabase Auth user id.
 *
 * Never used for authorization (removed on purpose):
 *   - ADMIN_SECRET_KEY / x-admin-key / admin_key cookie
 *   - any e-mail address, hardcoded or stored in a profile
 *   - user_metadata / client-supplied roles
 */

export type AdminRole = 'owner' | 'administrator' | 'staff'
const ROLE_RANK: Record<AdminRole, number> = { staff: 1, administrator: 2, owner: 3 }

export interface AdminContext {
  userId: string
  role: AdminRole
}

export type AdminCheck =
  | { status: 'ok'; ctx: AdminContext }
  | { status: 'unauthenticated' }
  | { status: 'forbidden' }
  | { status: 'mfa_required'; needsEnrollment: boolean }
  | { status: 'error' }

/** MFA is mandatory for admins. It may only be relaxed outside production, for local development. */
export function adminMfaRequired(): boolean {
  if (process.env.NODE_ENV === 'production') return true
  return process.env.ADMIN_REQUIRE_MFA !== 'false'
}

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

    if (adminMfaRequired()) {
      const { data: aal, error: aalError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
      if (aalError || !aal) return { status: 'error' }
      if (aal.currentLevel !== 'aal2') {
        return { status: 'mfa_required', needsEnrollment: aal.nextLevel !== 'aal2' }
      }
    }

    return { status: 'ok', ctx: { userId: user.id, role: admin.role as AdminRole } }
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
  /** require a TOTP verification within the last 15 minutes (refunds, credits, role-sensitive actions) */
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
  if (check.status === 'mfa_required') {
    return { ok: false, response: apiError('Multi-factor authentication required.', 401, { code: 'mfa_required' }) }
  }
  if (check.status === 'forbidden') return { ok: false, response: apiError('Not authorised.', 403) }
  if (check.status === 'error') return { ok: false, response: apiError('Service temporarily unavailable.', 503) }

  if (ROLE_RANK[check.ctx.role] < ROLE_RANK[minRole]) {
    await writeAudit({ actorId: check.ctx.userId, action: 'admin.insufficient_role', resourceType: new URL(request.url).pathname })
    return { ok: false, response: apiError('Not authorised.', 403) }
  }

  const limited = await enforceRateLimit(RATE_RULES.adminAccess, `${check.ctx.userId}`, false)
  if (!limited.ok && limited.response) return { ok: false, response: limited.response }

  if (options.stepUp && !(await hasRecentMfa())) {
    return { ok: false, response: apiError('Please re-verify your authenticator code to continue.', 401, { code: 'step_up_required' }) }
  }

  return { ok: true, ctx: check.ctx }
}

/** True when the session's most recent TOTP verification is under 15 minutes old. */
async function hasRecentMfa(): Promise<boolean> {
  try {
    const supabase = await createClient()
    // getClaims() exposes the verified JWT claims incl. the authentication-methods (amr) history.
    const auth = supabase.auth as unknown as {
      getClaims: () => Promise<{ data: { claims?: { amr?: Array<{ method: string; timestamp: number }> } } | null }>
    }
    const { data } = await auth.getClaims()
    const amr = data?.claims?.amr || []
    const totp = amr.filter((a) => a.method === 'totp').map((a) => a.timestamp)
    if (totp.length === 0) return false
    const latest = Math.max(...totp)
    return Date.now() / 1000 - latest < 15 * 60
  } catch {
    return false
  }
}
