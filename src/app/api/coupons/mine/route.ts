import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'

interface CreditSummary {
  available_credit: number
  active_lots: Array<{ id: string; original_amount: number; remaining_amount: number; issued_at: string; expires_at: string; source: string }>
  expired_lots: Array<{ id: string; original_amount: number; issued_at: string; expires_at: string; source: string }>
}

export async function GET() {
  try {
    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('Unauthorized', 401)
    const userId = userData.user.id

    const service = await createServiceClient()
    const [{ data: coupons, error }, { data: summary, error: sumError }] = await Promise.all([
      supabase
        .from('coupons')
        .select('id, code, friend_discount_percent, owner_reward_amount, max_uses, times_used, is_active, created_at')
        .eq('owner_id', userId)
        .is('archived_at', null)
        .order('created_at', { ascending: false }),
      service.rpc('get_customer_credit_summary', { p_customer: userId }),
    ])
    if (error) return apiError('Could not load your coupons.', 500)

    // Pending (reserved) redemptions: the key is in use by a friend's order awaiting payment verification.
    const couponIds = (coupons || []).map((c) => c.id)
    const reservedIds = new Set<string>()
    if (couponIds.length > 0) {
      const { data: reds, error: redError } = await service
        .from('coupon_redemptions')
        .select('coupon_id')
        .in('coupon_id', couponIds)
        .eq('status', 'reserved')
      if (redError) return apiError('Could not load your coupons.', 500)
      for (const r of reds || []) reservedIds.add(r.coupon_id as string)
    }
    const couponsWithState = (coupons || []).map((c) => ({ ...c, pending_redemption: reservedIds.has(c.id) }))

    const creditSummary = !sumError && summary && typeof summary === 'object' ? (summary as CreditSummary) : null
    let accountCredit = creditSummary ? Number(creditSummary.available_credit || 0) : 0
    if (!creditSummary) {
      const { data: customer } = await supabase.from('customers').select('account_credit').eq('id', userId).maybeSingle()
      accountCredit = Number(customer?.account_credit || 0)
    }

    return jsonNoStore({
      data: couponsWithState,
      account_credit: accountCredit,
      credit_lots: creditSummary?.active_lots || [],
      expired_credits: creditSummary?.expired_lots || [],
    })
  } catch (err) {
    return handleUnexpected(err, 'coupons:mine')
  }
}
