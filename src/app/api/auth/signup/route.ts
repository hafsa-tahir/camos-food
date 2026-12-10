import { NextRequest } from 'next/server'
import { z } from 'zod'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES, clientIp } from '@/lib/security/rateLimit'
import { hashKey, normalizeEmail, trustedAppUrl } from '@/lib/security/auth-helpers'
import { calculateDailyCalories } from '@/lib/utils'

// NOTE: no balance / role / admin fields are accepted. .strict() rejects unknown keys.
const signupSchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(100),
    email: z.string().trim().email('Invalid email address').max(254),
    // Passphrases are welcome: length matters, composition rules do not.
    password: z.string().min(8, 'Password must be at least 8 characters').max(128, 'Password is too long'),
    referral_code: z.string().trim().max(20).optional(),
    weight_kg: z.number().min(20).max(400).optional(),
    height_cm: z.number().min(80).max(260).optional(),
    age: z.number().int().min(10).max(100).optional(),
    gender: z.enum(['male', 'female']).optional(),
    activity_level: z.enum(['sedentary', 'light', 'moderate', 'active', 'very_active']).optional(),
    goal: z.enum(['lose_weight', 'maintain', 'gain_weight']).optional(),
    restrictions: z.array(z.string().trim().max(50)).max(20).optional(),
  })
  .strict()

const GENERIC_OK = {
  message:
    'If this email can be registered, we have sent a confirmation link. Please check your inbox, then sign in. If you already have an account, sign in or reset your password.',
}

/**
 * Customer signup using the supported Supabase flow (e-mail ownership must be verified).
 * Never: auto-confirms e-mails, overwrites an existing user's password, grants roles or credit.
 *
 * The referral code is intentionally NOT consumed or rewarded here. Referral discounts are applied
 * (and referral rewards issued) at checkout, atomically, after payment is verified.
 */
export async function POST(request: NextRequest) {
  try {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return apiError('Invalid request.', 400)
    }
    const parsed = signupSchema.safeParse(body)
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message || 'Invalid signup details.', 400)
    const input = parsed.data

    const email = normalizeEmail(input.email)
    const ip = clientIp(request)

    const limited = await enforceRateLimit(RATE_RULES.signup, ip)
    if (!limited.ok) return limited.response!
    const perEmail = await enforceRateLimit({ ...RATE_RULES.signup, name: 'signup-email', limit: 3 }, hashKey(email))
    if (!perEmail.ok) return perEmail.response!

    const supabase = await createClient()
    const { data, error } = await supabase.auth.signUp({
      email,
      password: input.password,
      options: {
        data: { name: input.name },
        emailRedirectTo: `${trustedAppUrl()}/auth/callback?next=/orders`,
      },
    })

    if (error) {
      // Policy / validation errors (weak password etc.) are safe to relay; everything else is generic.
      if (error.code === 'weak_password' || error.status === 422) {
        return apiError('That password is not accepted. Please choose a longer, less common password.', 400)
      }
      console.error('[signup] supabase error:', error.code)
      return apiError('We could not create your account right now. Please try again later.', 500)
    }

    const user = data?.user
    // Existing confirmed account: Supabase returns an obfuscated user with NO identities.
    // Do not write anything and do not reveal that the account exists.
    if (!user || !user.identities || user.identities.length === 0) {
      return jsonNoStore({ data: { requires_verification: true }, ...GENERIC_OK })
    }

    const service = await createServiceClient()
    // Idempotent; account_credit is never supplied (DB default 0).
    const { error: profileError } = await service
      .from('customers')
      .upsert({ id: user.id, email, name: input.name }, { onConflict: 'id', ignoreDuplicates: true })
    if (profileError) {
      console.error('[signup] profile creation failed:', profileError.code)
      // The auth user exists; the profile is created idempotently on first login. Do not leak details.
    }

    if (
      input.weight_kg && input.height_cm && input.age && input.gender && input.activity_level && input.goal
    ) {
      const calorie_target = calculateDailyCalories({
        weight_kg: input.weight_kg,
        height_cm: input.height_cm,
        age: input.age,
        gender: input.gender,
        activity_level: input.activity_level,
        goal: input.goal,
      })
      const { error: dietError } = await service.from('diet_profiles').upsert(
        {
          customer_id: user.id,
          weight_kg: input.weight_kg,
          height_cm: input.height_cm,
          age: input.age,
          gender: input.gender,
          activity_level: input.activity_level,
          goal: input.goal,
          calorie_target,
          restrictions: input.restrictions || [],
        },
        { onConflict: 'customer_id' }
      )
      if (dietError) console.error('[signup] diet profile failed:', dietError.code)
    }

    return jsonNoStore({ data: { requires_verification: true }, ...GENERIC_OK })
  } catch (err) {
    return handleUnexpected(err, 'signup')
  }
}
