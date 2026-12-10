import { NextRequest } from 'next/server'
import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES } from '@/lib/security/rateLimit'

const suggestSchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    description: z.string().trim().max(500).optional(),
    price: z.number().positive().max(100000),
    calories: z.number().int().positive().max(5000),
    protein_g: z.number().min(0).max(500).optional(),
    carbs_g: z.number().min(0).max(1000).optional(),
    fat_g: z.number().min(0).max(500).optional(),
    tags: z.array(z.string().trim().min(1).max(40).regex(/^[^:]+$/)).max(10).optional(), // ':' is reserved for system tags
    category: z.string().regex(/^[a-z][a-z_]{1,29}$/).optional(),
  })
  .strict()

/** A customer suggestion is always PENDING and always attributed to the authenticated user (enforced again by RLS). */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('Unauthorized', 401)

    const limited = await enforceRateLimit(RATE_RULES.suggest, userData.user.id)
    if (!limited.ok) return limited.response!

    const parsed = suggestSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message || 'Invalid suggestion.', 400)

    const { error } = await supabase
      .from('food_items')
      .insert({ ...parsed.data, status: 'pending', submitted_by: userData.user.id })
    if (error) {
      console.error('[suggest] insert failed:', error.code)
      return apiError('Could not submit your suggestion.', 400)
    }
    return jsonNoStore({ message: 'Food item suggestion submitted for review!' })
  } catch (err) {
    return handleUnexpected(err, 'menu:suggest')
  }
}
