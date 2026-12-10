import { createClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'

export async function GET() {
  try {
    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('Unauthorized', 401)
    const userId = userData.user.id

    const [{ data: coupons, error }, { data: customer }] = await Promise.all([
      supabase
        .from('coupons')
        .select('id, code, friend_discount_percent, owner_reward_amount, max_uses, times_used, is_active, created_at')
        .eq('owner_id', userId)
        .is('archived_at', null)
        .order('created_at', { ascending: false }),
      supabase.from('customers').select('account_credit').eq('id', userId).maybeSingle(),
    ])
    if (error) return apiError('Could not load your coupons.', 500)

    return jsonNoStore({ data: coupons || [], account_credit: Number(customer?.account_credit || 0) })
  } catch (err) {
    return handleUnexpected(err, 'coupons:mine')
  }
}
