import { NextRequest } from 'next/server'
import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES } from '@/lib/security/rateLimit'

const schema = z.object({ password: z.string().min(8).max(128) }).strict()

/**
 * Sets a new password for the CURRENT authenticated session only.
 * That session exists either because the user signed in, or because they followed a genuine,
 * expiring Supabase recovery link (/auth/callback exchanged it for a session). There is no
 * custom reset bypass: without a valid session this returns 401.
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = schema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError('Password must be between 8 and 128 characters.', 400)

    const supabase = await createClient()
    const { data, error: userError } = await supabase.auth.getUser()
    if (userError || !data?.user) return apiError('Your reset link is invalid or has expired. Please request a new one.', 401)

    const limited = await enforceRateLimit({ ...RATE_RULES.recover, name: 'password-change', limit: 5 }, data.user.id)
    if (!limited.ok) return limited.response!

    const { error } = await supabase.auth.updateUser({ password: parsed.data.password })
    if (error) {
      if (error.code === 'weak_password' || error.status === 422) {
        return apiError('That password is not accepted. Please choose a longer, less common password.', 400)
      }
      console.error('[reset-password] provider error:', error.code)
      return apiError('Could not update your password. Please try again.', 500)
    }
    return jsonNoStore({ message: 'Password updated.' })
  } catch (err) {
    return handleUnexpected(err, 'reset-password')
  }
}

