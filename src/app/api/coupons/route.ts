import { NextRequest } from 'next/server'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, mapDbError, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES } from '@/lib/security/rateLimit'
import { secureRandomCode } from '@/lib/security/auth-helpers'
import { REWARD_CONFIG } from '@/lib/rewards/config'

const COUPON_COLUMNS = 'id, code, friend_discount_percent, owner_reward_amount, max_uses, times_used, is_active, created_at'
const MAX_ACTIVE_COUPONS = 20

/** Own coupons only (user-scoped client => RLS; no e-mail based ownership expansion). */
export async function GET() {
  try {
    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return jsonNoStore({ data: null, all: [] })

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

/** Generates a referral code atomically via create_coupon_secure(). */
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
    const { error: upsertError } = await service
      .from('customers')
      .upsert(
        { id: user.id, email: user.email ?? '', name: String(user.user_metadata?.name || user.email?.split('@')[0] || 'Customer').slice(0, 100) },
        { onConflict: 'id', ignoreDuplicates: true }
      )
    if (upsertError) {
      if (upsertError.code === '23505') {
        return apiError('We found a problem with your account record. Please contact support so we can fix it safely.', 409)
      }
      return mapDbError(upsertError)
    }

    // Atomic limit + insert inside create_coupon_secure() (locks customer row FOR UPDATE).
    // Retry on the rare 23505 random code collision.
    for (let attempt = 0; attempt < 6; attempt++) {
      const code = `CAMO-${secureRandomCode(6)}`
      const { data, error } = await service.rpc('create_coupon_secure', {
        p_owner: user.id,
        p_code: code,
        p_friend_discount_percent: REWARD_CONFIG.friendDiscountPercent,
        p_owner_reward_amount: REWARD_CONFIG.ownerRewardPercentOfSubtotal, // legacy column shown as "20%" in UI; rules live in rewards/config.ts
        p_max_active: MAX_ACTIVE_COUPONS,
      })
      if (!error && data) {
        const coupon = data as { code: string }
        return jsonNoStore({
          data,
          message: `Your referral code ${coupon.code} is ready! Share it with friends for ${REWARD_CONFIG.friendDiscountPercent}% OFF.`,
        })
      }
      if (error?.code === '23505') continue
      if (error) return mapDbError(error)
      return apiError('Failed to generate referral code. Please try again.', 500)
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
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('You must be logged in.', 401)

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
