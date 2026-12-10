# Coupon and reward rules

All rules live in **one file**: `src/lib/rewards/config.ts`, and are passed into the database function
`create_order_secure()` as parameters. Percentages and PKR amounts are separate, explicitly named values.

## Rules implemented (these reproduce what the site already advertised)

| Rule | Value | Where |
|---|---|---|
| A **friend** redeeming someone else's code | **10 %** off the order subtotal | `friendDiscountPercent` |
| The **owner** redeeming **their own** code | **20 %** off the order subtotal (no referral reward is paid for self-use) | `ownerSelfDiscountPercent` |
| **Owner referral reward** when a friend's order is paid | **20 %** of that order's **subtotal**, credited as account credit (PKR) | `ownerRewardPercentOfSubtotal` |
| Coupon usage | **single use** (`max_uses = 1`); one coupon per order | coupon row lock + `coupon_redemptions` |
| Coupons a customer may generate | max 10 per hour, max 20 active; e-mail must be confirmed | `/api/coupons` |
| Who sets the numbers | **the server only**. Clients can never send a discount, reward, owner id or limit | |

## Life-cycle (money-safe)

1. **Checkout** (`create_order_secure`): coupon row is locked, redemption is **reserved** (`reserved`), credit is
   **spent atomically** (balance can never go negative), order + items + pending subscriptions are written in one
   database transaction. If anything fails everything rolls back.
2. **Payment verified** (admin verifies JazzCash/COD, or Stripe webhook after amount/currency checks) →
   `settle_order_payment()`: redemption becomes `redeemed`, `coupons.times_used` increments, the owner's reward is
   credited **exactly once** (unique index on the redemption id), subscriptions activate.
3. **Cancelled / rejected / expired / failed** → `_release_order_holds()`: reservation is released (coupon usable
   again), spent credit is returned (ledger entry, once).
4. **Refunded** (`refund_order`, admin only): credit spent is returned; the owner's reward is reversed **if the owner
   still has it**. If the owner already spent it, it is **not** clawed back into a negative balance; the redemption is
   flagged `needs_owner_review` for you to decide.

Every credit movement is a row in `credit_ledger` (append-only). `customers.account_credit` is only ever changed by the
ledger functions; a test asserts balance = sum(ledger) for every customer.
Existing balances are preserved: migration 005 writes one `opening_balance` ledger row per customer with credit.

## Contradictions found in the old code (resolved conservatively)

| Old behaviour | Conflict | What the new code does |
|---|---|---|
| Orders API credited the owner **PKR = 20 % of subtotal at order creation** (even unpaid) | reward before payment | Reward only after verified payment |
| Stripe webhook credited `owner_reward_amount` (DB default **200**) | field used as PKR; the same column is shown as "20 %" in the UI and used as a percentage elsewhere | `owner_reward_amount` is no longer used for any maths (kept only so the coupons page still renders "20%"). |
| Signup with a code paid the owner a **fixed PKR 200** and consumed the coupon | two different reward formulas for one coupon; friend lost the code | **Disabled** (`signupReferralRewardPkr = 0`). Code is applied at checkout instead. |
| DB default `owner_reward_amount = 200`, `max_uses = 10` vs code `max_uses = 1` | inconsistent | Code creates single-use coupons; DB defaults are irrelevant. |

## ⚠️ OWNER DECISIONS REQUIRED before going live (nothing below is silently invented)

Mark each with your choice; defaults shown are what the code does **today**.

1. **Signup reward.** Should signing up with a referral code pay the code owner anything? *(Default: no. Old code paid PKR 200.)*
2. **Signup vs purchase reward.** If yes to (1), may one friend generate both? *(n/a while (1) is no.)*
3. **Self-redemption.** Owner gets 20 % off own code, no reward. Keep? *(Default: yes.)*
4. **Reward base.** 20 % of order **subtotal** (default, matches old code) vs of the **cash actually paid** (after discounts/credit)?
   The current default means a friend's 10 % discount does not reduce the owner's reward.
5. **Stacking.** Coupon % + deal discount + credit are currently **additive**, each capped so the total never goes below 0.
   Coupon % is taken from the subtotal (not after the deal). Confirm or change.
6. **Orders fully paid with credit** do **not** earn the owner a reward (prevents a credit→reward loop). Confirm.
7. **Expiry.** Rewards and coupons never expire today. Add an expiry?
8. **Refund of a reward the owner already spent** → flagged for you (see above). Confirm that is the policy you want.
9. **COD.** Reward is issued when an admin clicks *Verify payment* ("cash collected"). Confirm.

To change a percentage: edit `src/lib/rewards/config.ts` (one place) and redeploy; no database change is needed.

