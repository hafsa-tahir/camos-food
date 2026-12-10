import { cookies } from 'next/headers'
import { NextRequest } from 'next/server'
import { z } from 'zod'
import { createClient as createSupabaseJsClient } from '@supabase/supabase-js'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES } from '@/lib/security/rateLimit'
import {
  ADMIN_SESSION_COOKIE,
  verifyAdminSessionToken,
  isRecentAdminAuth,
  adminSessionCookieOptions,
} from '@/lib/security/adminSession'
import { writeAudit } from '@/lib/security/audit'

const schema = z
  .object({
    password: z.string().min(8).max(128),
    current_password: z.string().min(1).max(200).optional(),
  })
  .strict()

const RECOVERY_WINDOW_SECONDS = 30 * 60

async function hasRecentRecoveryClaim(supabase: Awaited<ReturnType<typeof createClient>>): Promise<boolean> {
  try {
    const auth = supabase.auth as unknown as {
      getClaims?: () => Promise<{ data: { claims?: { amr?: Array<{ method: string; timestamp: number }> } } | null }>
    }
    if (typeof auth.getClaims !== 'function') return false
    const { data } = await auth.getClaims()
    const amr = data?.claims?.amr || []
    const nowSec = Date.now() / 1000
    return amr.some((a) => a.method === 'recovery' && Number.isFinite(a.timestamp) && nowSec - a.timestamp < RECOVERY_WINDOW_SECONDS)
  } catch {
    return false
  }
}

async function verifyCurrentPassword(email: string, currentPassword: string): Promise<boolean> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !anonKey) throw new Error('Missing Supabase public config')
  const verifier = createSupabaseJsClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data, error } = await verifier.auth.signInWithPassword({ email, password: currentPassword })
  return !error && !!data?.user
}

/**
 * Sets a new password for the CURRENT authenticated session.
 *  - Genuine Supabase password-recovery sessions (JWT `amr` contains a recent `recovery` claim)
 *    may set a new password directly.
 *  - Ordinary logged-in sessions MUST verify `current_password` first so a stolen/shared browser
 *    tab cannot silently take over the account.
 *  - Active administrators changing their password outside recovery must also hold AAL2 MFA.
 *  - Other sessions are revoked (`signOut({ scope: 'others' })`) after a successful change.
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = schema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError('Password must be between 8 and 128 characters.', 400)

    const supabase = await createClient()
    const { data, error: userError } = await supabase.auth.getUser()
    if (userError || !data?.user) {
      return apiError('Your reset link is invalid or has expired. Please request a new one.', 401)
    }
    const user = data.user

    const limited = await enforceRateLimit({ ...RATE_RULES.recover, name: 'password-change', limit: 5 }, user.id)
    if (!limited.ok) return limited.response!

    const isRecovery = await hasRecentRecoveryClaim(supabase)

    const service = await createServiceClient()
    const { data: adminRow, error: adminErr } = await service
      .from('admin_users')
      .select('role, is_active')
      .eq('user_id', user.id)
      .maybeSingle()
    if (adminErr) return apiError('Service temporarily unavailable.', 503)
    const isActiveAdmin = !!(adminRow && adminRow.is_active)

    if (!isRecovery) {
      if (isActiveAdmin) {
        const cookieStore = await cookies()
        const session = verifyAdminSessionToken(cookieStore.get(ADMIN_SESSION_COOKIE)?.value, user.id)
        if (!session || !isRecentAdminAuth(session.iat)) {
          return apiError('Recent administrator password verification is required before changing an administrator password.', 401, {
            code: 'step_up_required',
          })
        }
      }

      if (!parsed.data.current_password) {
        return apiError('Please enter your current password to change it.', 400, {
          code: 'current_password_required',
        })
      }
      if (!user.email) return apiError('Could not verify your account.', 400)
      const verified = await verifyCurrentPassword(user.email, parsed.data.current_password)
      if (!verified) {
        return apiError('Current password is incorrect.', 401)
      }
    }

    const { error } = await supabase.auth.updateUser({ password: parsed.data.password })
    if (error) {
      if (error.code === 'weak_password' || error.status === 422) {
        return apiError('That password is not accepted. Please choose a longer, less common password.', 400)
      }
      console.error('[reset-password] provider error:', error.code)
      return apiError('Could not update your password. Please try again.', 500)
    }

    // Revoke other active sessions so stolen or old tokens cannot survive a password change.
    try {
      await supabase.auth.signOut({ scope: 'others' })
    } catch {
      // best-effort; do not falsely fail an already-completed password update
    }

    if (isActiveAdmin) {
      await writeAudit({
        actorId: user.id,
        action: 'admin.password_changed',
        resourceType: 'admin_users',
        resourceId: user.id,
        after: { via_recovery: isRecovery, other_sessions_revoked: true },
      })
    }

    const res = jsonNoStore({ message: 'Password updated. Other sessions have been signed out.' })
    if (isActiveAdmin) {
      res.cookies.set(ADMIN_SESSION_COOKIE, '', adminSessionCookieOptions(0))
    }
    return res
  } catch (err) {
    return handleUnexpected(err, 'reset-password')
  }
}
