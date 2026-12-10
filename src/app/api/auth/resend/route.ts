import { NextRequest } from 'next/server'
import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES, clientIp } from '@/lib/security/rateLimit'
import { hashKey, normalizeEmail, trustedAppUrl } from '@/lib/security/auth-helpers'

const schema = z.object({ email: z.string().trim().email().max(254) }).strict()
const GENERIC = { message: 'If this account needs confirmation, a new confirmation link has been sent.' }

export async function POST(request: NextRequest) {
  try {
    const parsed = schema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError('Please enter a valid email address.', 400)
    const email = normalizeEmail(parsed.data.email)

    const byEmail = await enforceRateLimit(RATE_RULES.resend, hashKey(email))
    if (!byEmail.ok) return byEmail.response!
    const byIp = await enforceRateLimit({ ...RATE_RULES.resend, name: 'resend-ip', limit: 10 }, clientIp(request))
    if (!byIp.ok) return byIp.response!

    const supabase = await createClient()
    const { error } = await supabase.auth.resend({
      type: 'signup',
      email,
      options: { emailRedirectTo: `${trustedAppUrl()}/auth/callback?next=/orders` },
    })
    if (error) console.error('[resend] provider error:', error.code)
    return jsonNoStore(GENERIC)
  } catch (err) {
    return handleUnexpected(err, 'resend')
  }
}

