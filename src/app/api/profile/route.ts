import { NextRequest } from 'next/server'
import { z } from 'zod'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES } from '@/lib/security/rateLimit'
import { calculateDailyCalories } from '@/lib/utils'
import type { CalorieCalculationInput } from '@/lib/types'

// Only profile fields. Balances, ids, roles and e-mail are not editable here (strict => rejected).
const profileSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    phone: z.string().trim().max(30).regex(/^[0-9+\-()\s]*$/, 'Invalid phone number').optional(),
    address: z.string().trim().max(500).optional(),
    weight_kg: z.number().min(20).max(400).optional(),
    height_cm: z.number().min(80).max(260).optional(),
    age: z.number().int().min(10).max(100).optional(),
    gender: z.enum(['male', 'female']).optional(),
    activity_level: z.enum(['sedentary', 'light', 'moderate', 'active', 'very_active']).optional(),
    goal: z.enum(['lose_weight', 'maintain', 'gain_weight']).optional(),
    restrictions: z.array(z.string().trim().max(50)).max(20).optional(),
  })
  .strict()

const CUSTOMER_COLUMNS = 'id, name, email, phone, address, account_credit, avatar_url'

export async function GET() {
  try {
    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('Unauthorized', 401)
    const userId = userData.user.id

    // Reconcile any overdue 90-day credits so the displayed balance never includes expired lots.
    try {
      const service = await createServiceClient()
      await service.rpc('reconcile_expired_credits', { p_customer: userId })
    } catch {
      // best-effort; checkout enforces expiry authoritatively inside the DB transaction
    }

    // User-scoped client: RLS guarantees these are the caller's own rows.
    const [{ data: customer }, { data: dietProfile }] = await Promise.all([
      supabase.from('customers').select(CUSTOMER_COLUMNS).eq('id', userId).maybeSingle(),
      supabase.from('diet_profiles').select('*').eq('customer_id', userId).maybeSingle(),
    ])
    return jsonNoStore({ data: { customer, diet_profile: dietProfile } })
  } catch (err) {
    return handleUnexpected(err, 'profile:get')
  }
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('Unauthorized', 401)
    const userId = userData.user.id

    const limited = await enforceRateLimit(RATE_RULES.profileWrite, userId, false)
    if (!limited.ok) return limited.response!

    const parsed = profileSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message || 'Invalid profile data.', 400)
    const input = parsed.data

    const customerUpdate: Record<string, string> = {}
    if (input.name !== undefined) customerUpdate.name = input.name
    if (input.phone !== undefined) customerUpdate.phone = input.phone
    if (input.address !== undefined) customerUpdate.address = input.address

    if (Object.keys(customerUpdate).length > 0) {
      const { error } = await supabase.from('customers').update(customerUpdate).eq('id', userId)
      if (error) {
        console.error('[profile] customer update failed:', error.code)
        return apiError('Could not update your profile.', 500)
      }
    }

    const dietFields = {
      weight_kg: input.weight_kg,
      height_cm: input.height_cm,
      age: input.age,
      gender: input.gender,
      activity_level: input.activity_level,
      goal: input.goal,
      restrictions: input.restrictions,
    }
    const provided = Object.fromEntries(Object.entries(dietFields).filter(([, v]) => v !== undefined))

    if (Object.keys(provided).length > 0) {
      const { data: existing, error: readError } = await supabase.from('diet_profiles').select('*').eq('customer_id', userId).maybeSingle()
      if (readError) return apiError('Could not update your profile.', 500)

      // Only provided fields override stored ones (omitted fields never become undefined/null).
      const merged = { ...(existing || {}), ...provided } as Partial<CalorieCalculationInput> & Record<string, unknown>
      let calorie_target: number | undefined
      if (merged.weight_kg && merged.height_cm && merged.age && merged.gender && merged.activity_level && merged.goal) {
        calorie_target = calculateDailyCalories({
          weight_kg: Number(merged.weight_kg),
          height_cm: Number(merged.height_cm),
          age: Number(merged.age),
          gender: merged.gender,
          activity_level: merged.activity_level,
          goal: merged.goal,
        })
      }

      const { error } = await supabase
        .from('diet_profiles')
        .upsert({ customer_id: userId, ...provided, ...(calorie_target ? { calorie_target } : {}) }, { onConflict: 'customer_id' })
      if (error) {
        console.error('[profile] diet upsert failed:', error.code)
        return apiError('Could not update your diet profile.', 500)
      }
    }

    return jsonNoStore({ message: 'Profile updated successfully' })
  } catch (err) {
    return handleUnexpected(err, 'profile:update')
  }
}
