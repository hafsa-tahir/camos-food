import { NextRequest } from 'next/server'
import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES, clientIp } from '@/lib/security/rateLimit'
import { hashKey, normalizeEmail, trustedAppUrl } from '@/lib/security/auth-helpers'

const schema = z.object({ email: z.string().trim().email().max(254) }).strict()

/** Always answers identically so it cannot be used to discover which e-mails are registered. */
const GENERIC = { message: 'If an account exists for that email, a password reset link has been sent.' }

export async function POST(request: NextRequest) {
  try {
    const parsed = schema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError('Please enter a valid email address.', 400)
    const email = normalizeEmail(parsed.data.email)

    const byEmail = await enforceRateLimit(RATE_RULES.recover, hashKey(email))
    if (!byEmail.ok) return byEmail.response!
    const byIp = await enforceRateLimit({ ...RATE_RULES.recover, name: 'recover-ip', limit: 10 }, clientIp(request))
    if (!byIp.ok) return byIp.response!

    const supabase = await createClient()
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${trustedAppUrl()}/auth/callback?next=/reset-password`,
    })
    if (error) console.error('[forgot-password] provider error:', error.code)

    return jsonNoStore(GENERIC)
  } catch (err) {
    return handleUnexpected(err, 'forgot-password')
  }
}

