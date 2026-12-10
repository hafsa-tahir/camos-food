/**
 * Authoritative, owner-approved coupon & reward business rules:
 *   - Friend referral discount ....................... 10% of original order subtotal
 *   - Coupon owner referral reward ................... 20% of original order subtotal (after verified payment)
 *   - Self-redemption ................................ STRICTLY PROHIBITED
 *   - Signup reward .................................. DISABLED (PKR 0)
 *   - Promotional deal + coupon stacking ............. ALLOWED
 *   - Coupon + existing reward credit stacking ....... ALLOWED
 *   - Reward credit expiration ....................... 90 days after issuance (FIFO spending)
 *   - Refund after reward already spent .............. Manual administrator review (no negative balance)
 *   - Zero-cash / 100% credit orders ................. No referral reward
 *
 * Percentages and PKR amounts are always separate, explicitly named values.
 */
export const SELF_REDEMPTION_MESSAGE =
  'You cannot use your own referral coupon. Share it with a friend to earn rewards.'

export const REWARD_CONFIG = {
  /** % discount a friend gets when redeeming another customer's referral code */
  friendDiscountPercent: 10,
  /** % of the referred order's original subtotal credited to the code owner after verified payment */
  ownerRewardPercentOfSubtotal: 20,
  /** Owner self-redemption is strictly prohibited */
  allowSelfRedemption: false,
  /** Signup bonus is disabled */
  signupReferralRewardPkr: 0,
  /** Individual reward credit validity in days from issuance */
  creditValidityDays: 90,
  /** Max coupons a customer may generate per hour */
  couponGenerationPerHour: 10,
} as const

/** Passed to create_order_secure() so the DB enforces the authoritative percentages. */
export function rewardConfigForDb() {
  return {
    friend_percent: REWARD_CONFIG.friendDiscountPercent,
    owner_reward_percent: REWARD_CONFIG.ownerRewardPercentOfSubtotal,
  }
}
