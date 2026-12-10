import { NextRequest } from 'next/server'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES } from '@/lib/security/rateLimit'
import { secureRandomCode } from '@/lib/security/auth-helpers'
import { REWARD_CONFIG } from '@/lib/rewards/config'

const COUPON_COLUMNS = 'id, code, friend_discount_percent, owner_reward_amount, max_uses, times_used, is_active, created_at'
const MAX_ACTIVE_COUPONS = 20

/** Own coupons only (user-scoped client => RLS; no e-mail based ownership expansion). */
export async function GET() {
  try {
    const supabase = await createClient()
    const { data: userData } = await supabase.auth.getUser()
    if (!userData?.user) return jsonNoStore({ data: null, all: [] })

    const { data: coupons, error } = await supabase
      .from('coupons')
      .select(COUPON_COLUMNS)
      .eq('owner_id', userData.user.id)
      .is('archived_at', null)
      .order('created_at', { ascending: false })
    if (error) return apiError('Could not load your coupons.', 500)
    return jsonNoStore({ data: coupons?.[0] ?? null, all: coupons ?? [] })
  } catch (err) {
    return handleUnexpected(err, 'coupons:list')
  }
}

/** Generates a referral code. The client supplies NOTHING: discount, reward, owner and limits are server-set. */
export async function POST() {
  try {
    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('You must have an account and be logged in to generate a referral code.', 401)
    const user = userData.user
    if (!user.email_confirmed_at) return apiError('Please confirm your email address before creating a referral code.', 403)

    const limited = await enforceRateLimit(RATE_RULES.couponCreate, user.id)
    if (!limited.ok) return limited.response!

    const service = await createServiceClient()
    await service
      .from('customers')
      .upsert(
        { id: user.id, email: user.email ?? '', name: String(user.user_metadata?.name || user.email?.split('@')[0] || 'Customer').slice(0, 100) },
        { onConflict: 'id', ignoreDuplicates: true }
      )

    const { count } = await service
      .from('coupons')
      .select('id', { count: 'exact', head: true })
      .eq('owner_id', user.id)
      .eq('is_active', true)
      .is('archived_at', null)
    if ((count || 0) >= MAX_ACTIVE_COUPONS) return apiError('You already have the maximum number of active referral codes.', 409)

    // Cryptographically secure code; a unique constraint is the real collision guard.
    for (let attempt = 0; attempt < 6; attempt++) {
      const code = `CAMO-${secureRandomCode(6)}`
      const { data, error } = await service
        .from('coupons')
        .insert({
          code,
          owner_id: user.id,
          friend_discount_percent: REWARD_CONFIG.friendDiscountPercent,
          owner_reward_amount: REWARD_CONFIG.ownerSelfDiscountPercent, // legacy column shown as "20%" in the UI; rules live in rewards/config.ts
          max_uses: 1,
          times_used: 0,
          is_active: true,
        })
        .select(COUPON_COLUMNS)
        .single()
      if (!error && data) {
        return jsonNoStore({
          data,
          message: `Your referral code ${data.code} is ready! Share it with friends for ${REWARD_CONFIG.friendDiscountPercent}% OFF.`,
        })
      }
      if (error?.code !== '23505') {
        console.error('[coupons] insert failed:', error?.code)
        return apiError('Failed to generate referral code. Please try again.', 500)
      }
    }
    return apiError('Failed to generate a unique referral code. Please try again.', 500)
  } catch (err) {
    return handleUnexpected(err, 'coupons:create')
  }
}

/** Coupons tied to financial history are ARCHIVED (deactivated), never hard-deleted. Owner only. */
export async function DELETE(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: userData } = await supabase.auth.getUser()
    if (!userData?.user) return apiError('You must be logged in.', 401)

    const id = request.nextUrl.searchParams.get('id')
    const code = request.nextUrl.searchParams.get('code')?.trim().toUpperCase()
    if (!id && !code) return apiError('Coupon ID or code is required.', 400)
    if (id && !/^[0-9a-f-]{36}$/i.test(id)) return apiError('Invalid coupon.', 400)

    const service = await createServiceClient()
    let query = service
      .from('coupons')
      .update({ is_active: false, archived_at: new Date().toISOString() })
      .eq('owner_id', userData.user.id) // ownership by immutable user id
      .is('archived_at', null)
    query = id ? query.eq('id', id) : query.eq('code', code!)

    const { data, error } = await query.select('id')
    if (error) return apiError('Could not remove this referral key.', 500)
    if (!data || data.length === 0) return apiError('Referral key not found.', 404)
    return jsonNoStore({ message: 'Referral key archived' })
  } catch (err) {
    return handleUnexpected(err, 'coupons:archive')
  }
}
