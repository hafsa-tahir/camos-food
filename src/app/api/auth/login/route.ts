import { NextRequest } from 'next/server'
import { z } from 'zod'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES, clientIp } from '@/lib/security/rateLimit'
import { hashKey, normalizeEmail } from '@/lib/security/auth-helpers'

const loginSchema = z
  .object({
    email: z.string().trim().email().max(254),
    password: z.string().min(1).max(200),
  })
  .strict()

const GENERIC_FAILURE = 'Invalid email or password.'

/**
 * Customer login.
 *
 * This endpoint ONLY authenticates through Supabase Auth. It never:
 *  - resets or changes a password,
 *  - confirms an e-mail address,
 *  - creates accounts,
 *  - grants administrator privileges (admin access is decided server-side from `admin_users`).
 */
export async function POST(request: NextRequest) {
  try {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return apiError('Invalid request.', 400)
    }
    const parsed = loginSchema.safeParse(body)
    if (!parsed.success) return apiError('Please enter a valid email and password.', 400)

    const email = normalizeEmail(parsed.data.email)
    const ip = clientIp(request)

    const perAccount = await enforceRateLimit(RATE_RULES.login, `acct:${hashKey(email)}:${ip}`)
    if (!perAccount.ok) return perAccount.response!
    const perIp = await enforceRateLimit({ ...RATE_RULES.login, name: 'login-ip', limit: 30 }, ip)
    if (!perIp.ok) return perIp.response!

    const supabase = await createClient()
    const { data, error } = await supabase.auth.signInWithPassword({ email, password: parsed.data.password })

    if (error || !data?.user) {
      // Supabase only reports an unconfirmed e-mail AFTER the password was verified,
      // so this does not allow probing which addresses exist.
      if (error?.code === 'email_not_confirmed') {
        return apiError('Please confirm your email address before signing in. Check your inbox or request a new link.', 403, {
          code: 'email_not_confirmed',
        })
      }
      return apiError(GENERIC_FAILURE, 401)
    }

    const user = data.user

    // Load, or idempotently initialise, the customer profile for the VERIFIED auth user id.
    const service = await createServiceClient()
    const { error: upsertError } = await service.from('customers').upsert(
      {
        id: user.id,
        email: user.email ?? email,
        name: String(user.user_metadata?.name || (user.email ?? email).split('@')[0]).slice(0, 100),
      },
      { onConflict: 'id', ignoreDuplicates: true }
    )
    if (upsertError) {
      if (upsertError.code === '23505') {
        // A legacy profile already owns this e-mail under a different auth id. Never auto-merge or
        // re-point accounts (that is how takeovers happen): flag it for manual, verified resolution.
        console.error('[login] profile e-mail already belongs to a different auth id; needs manual review')
        return apiError('We found a problem with your account record. Please contact support so we can fix it safely.', 409, {
          code: 'account_needs_review',
        })
      }
      console.error('[login] profile init failed:', upsertError.code)
      return apiError('Could not load your account. Please try again.', 500)
    }

    const { data: customer, error: customerError } = await service
      .from('customers')
      .select('id, name, email, phone, address, account_credit')
      .eq('id', user.id)
      .maybeSingle()
    if (customerError || !customer) return apiError('Could not load your account. Please try again.', 500)

    // The session lives in HttpOnly cookies set by Supabase; no tokens are returned in the body.
    return jsonNoStore({
      data: { user: { id: user.id, email: user.email }, customer, redirectUrl: '/orders' },
      message: 'Signed in successfully',
    })
  } catch (err) {
    return handleUnexpected(err, 'login')
  }
}
