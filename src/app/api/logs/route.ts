import { NextRequest } from 'next/server'
import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'
import { getPakistanDateString } from '@/lib/schedule'

const dateRe = /^\d{4}-\d{2}-\d{2}$/
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const logSchema = z
  .object({
    food_item_id: z.string().regex(uuidRe).optional(),
    custom_item_name: z.string().trim().min(1).max(100).optional(),
    date: z.string().regex(dateRe).optional(),
    meal_slot: z.enum(['breakfast', 'lunch', 'dinner', 'snack']),
    calories: z.number().int().positive().max(5000),
    protein_g: z.number().min(0).max(500).optional(),
    carbs_g: z.number().min(0).max(1000).optional(),
    fat_g: z.number().min(0).max(500).optional(),
    quantity: z.number().int().positive().max(20).optional(),
  })
  .strict()

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('Unauthorized', 401)

    const date = request.nextUrl.searchParams.get('date') || getPakistanDateString()
    if (!dateRe.test(date)) return apiError('Invalid date.', 400)

    // User-scoped client: RLS limits this to the caller's own logs.
    const { data, error } = await supabase
      .from('daily_meal_logs')
      .select('*, food_items(name, image_url)')
      .eq('customer_id', userData.user.id)
      .eq('date', date)
      .order('created_at', { ascending: true })
      .limit(200)
    if (error) return apiError('Could not load your meal log.', 500)

    const totalCalories = (data || []).reduce((sum, log) => sum + log.calories * (log.quantity || 1), 0)
    return jsonNoStore({ data: { logs: data || [], total_calories: totalCalories, date } })
  } catch (err) {
    return handleUnexpected(err, 'logs:get')
  }
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('Unauthorized', 401)

    const parsed = logSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message || 'Invalid meal log.', 400)
    const input = parsed.data

    const { data, error } = await supabase
      .from('daily_meal_logs')
      .insert({
        customer_id: userData.user.id,
        food_item_id: input.food_item_id || null,
        custom_item_name: input.custom_item_name || null,
        date: input.date || getPakistanDateString(),
        meal_slot: input.meal_slot,
        calories: input.calories,
        protein_g: input.protein_g || 0,
        carbs_g: input.carbs_g || 0,
        fat_g: input.fat_g || 0,
        quantity: input.quantity || 1,
      })
      .select()
      .single()
    if (error || !data) return apiError('Could not save your meal log.', 400)
    return jsonNoStore({ data, message: 'Meal logged successfully' })
  } catch (err) {
    return handleUnexpected(err, 'logs:create')
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('Unauthorized', 401)

    const logId = request.nextUrl.searchParams.get('id')
    if (!logId || !uuidRe.test(logId)) return apiError('Log ID required', 400)

    const { data, error } = await supabase
      .from('daily_meal_logs')
      .delete()
      .eq('id', logId)
      .eq('customer_id', userData.user.id)
      .select('id')
    if (error) return apiError('Could not delete this log.', 400)
    if (!data || data.length === 0) return apiError('Log not found.', 404)
    return jsonNoStore({ message: 'Log deleted' })
  } catch (err) {
    return handleUnexpected(err, 'logs:delete')
  }
}
