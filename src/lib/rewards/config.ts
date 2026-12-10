/**
 * Centralised reward / coupon business rules.
 *
 * These numbers reproduce the rules the app already advertises and uses:
 *   - friend redeeming a referral code .......... 10% off
 *   - owner redeeming their own code ............ 20% off (advertised "20% reward")
 *   - owner referral reward after friend's order . 20% of the order subtotal, as account credit (PKR)
 *
 * Percentages and PKR amounts are ALWAYS separate, explicitly named values.
 *
 * Rules that are NOT confirmed by the owner are switched OFF here and listed in
 * security/COUPON_AND_REWARD_RULES.md ("Required owner decisions").
 */
export const REWARD_CONFIG = {
  /** % discount a friend gets when redeeming someone else's code */
  friendDiscountPercent: 10,
  /** % discount an owner gets when redeeming their own code */
  ownerSelfDiscountPercent: 20,
  /** % of the referred order subtotal credited to the code owner once payment is verified */
  ownerRewardPercentOfSubtotal: 20,
  /**
   * UNCONFIRMED: the old signup endpoint paid the code owner a fixed PKR 200 on signup.
   * That contradicts the purchase-based 20% reward above, so it is disabled (0) until the owner decides.
   */
  signupReferralRewardPkr: 0,
  /** Max coupons a customer may generate per hour */
  couponGenerationPerHour: 10,
} as const

/** Passed to the database so the DB never relies on ambiguous coupon columns. */
export function rewardConfigForDb() {
  return {
    friend_percent: REWARD_CONFIG.friendDiscountPercent,
    owner_self_percent: REWARD_CONFIG.ownerSelfDiscountPercent,
    owner_reward_percent: REWARD_CONFIG.ownerRewardPercentOfSubtotal,
  }
}

