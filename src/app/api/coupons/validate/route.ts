import { NextRequest } from 'next/server'
import { z } from 'zod'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES } from '@/lib/security/rateLimit'
import { REWARD_CONFIG } from '@/lib/rewards/config'
import { priceCart } from '@/lib/catalog'

const schema = z
  .object({
    code: z.string().trim().min(3).max(20),
    items: z
      .array(z.object({ food_item_id: z.string().min(1).max(100), quantity: z.number().int().min(1).max(20) }).strict())
      .min(1)
      .max(30),
  })
  .strict()

function canonicalKey(raw: string): string {
  const m = raw.match(/^subscription-(winter_7|diet_5|diet_7|desi_5|desi_7_chicken|desi_7_beef)-\d+$/)
  return m ? `plan-${m[1]}` : raw
}

const NOT_AVAILABLE = 'This coupon code is invalid or no longer available.'

/**
 * Coupon PREVIEW. The discount is computed from server-side prices of the submitted cart lines;
 * a client-supplied subtotal is never accepted. Checkout recomputes everything atomically.
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: userData } = await supabase.auth.getUser()
    if (!userData?.user) return apiError('Please sign in to apply a coupon.', 401)
    const userId = userData.user.id

    const limited = await enforceRateLimit(RATE_RULES.couponValidate, userId)
    if (!limited.ok) return limited.response!

    const parsed = schema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError('Please enter a coupon code.', 400)

    const code = parsed.data.code.toUpperCase()
    const service = await createServiceClient()

    const { data: coupon } = await service
      .from('coupons')
      .select('id, code, owner_id, is_active, times_used, max_uses')
      .eq('code', code)
      .is('archived_at', null)
      .maybeSingle()
    if (!coupon || !coupon.is_active) return apiError(NOT_AVAILABLE, 400)

    const { count: reserved } = await service
      .from('coupon_redemptions')
      .select('id', { count: 'exact', head: true })
      .eq('coupon_id', coupon.id)
      .eq('status', 'reserved')
    if ((coupon.times_used || 0) + (reserved || 0) >= (coupon.max_uses || 1)) return apiError(NOT_AVAILABLE, 400)

    const subtotal = await priceCart(service, parsed.data.items.map((i) => ({ key: canonicalKey(i.food_item_id), qty: i.quantity })))
    if (subtotal === null) return apiError('An item in your cart is no longer available. Please refresh your cart.', 400)

    const isOwner = coupon.owner_id === userId
    const percent = isOwner ? REWARD_CONFIG.ownerSelfDiscountPercent : REWARD_CONFIG.friendDiscountPercent
    const discountAmount = Math.round(subtotal * percent) / 100

    return jsonNoStore({
      data: {
        code: coupon.code,
        discount_percent: percent,
        discount_amount: discountAmount,
        is_owner_reward: isOwner,
        estimate: true,
      },
      message: isOwner
        ? `Your ${percent}% reward applies! You save PKR ${discountAmount}.`
        : `Referral code ${coupon.code} applied! You save ${percent}% (PKR ${discountAmount}).`,
    })
  } catch (err) {
    return handleUnexpected(err, 'coupons:validate')
  }
}
