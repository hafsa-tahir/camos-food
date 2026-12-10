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


---

## Plain-language summary of every financial rule that is implemented today

1. **A friend uses someone else's coupon**: the friend pays 10 % less on the *whole items total* (before any deal or credit).
2. **You use your own coupon**: you pay 20 % less; nobody receives a reward for it.
3. **Reward for the code owner**: after the friend's payment is *confirmed* (Stripe webhook, or an admin clicking
   Verify for JazzCash / Cash on Delivery), the owner receives account credit equal to 20 % of the friend's *items
   total*, once. If the friend's order is cancelled or rejected first, no reward is ever created.
4. **Account credit**: can be spent at checkout; the server uses the smaller of (what you ask for, what you have,
   what you still owe). It is taken immediately and **given back** if the order is cancelled/rejected/expires.
5. **Deal discounts**: only if the deal is active, inside its dates, the order meets the deal minimum, and only on
   the products/category the deal covers; capped by the deal maximum and never above the eligible amount.
6. **Stacking**: deal + coupon + credit are *added* (each computed from the items total; total can never go below 0).
7. **One use per coupon**; two people clicking at the same instant cannot both get it (proved with real concurrent
   connections, see `security/SECURITY_TEST_REPORT.md`).
8. **Orders fully paid with credit** pay no referral reward (prevents earn-spend loops).
9. **Refund**: spent credit returns to the customer; the owner's reward is taken back only if the owner still has
   it, otherwise the order is flagged `needs_owner_review` (no negative balances, nothing silently forgiven).
10. **Signup bonus**: none (old code gave PKR 200; disabled until you decide).

## Where each UNCONFIRMED rule is implemented (change here once you decide)

| Open decision | Current behaviour | Exact location to change |
|---|---|---|
| Friend discount % | 10 | `src/lib/rewards/config.ts` -> `friendDiscountPercent` |
| Owner self-use discount % | 20 | `src/lib/rewards/config.ts` -> `ownerSelfDiscountPercent` |
| Owner reward % | 20 | `src/lib/rewards/config.ts` -> `ownerRewardPercentOfSubtotal` |
| Signup reward (PKR) | 0 (disabled) | `src/lib/rewards/config.ts` -> `signupReferralRewardPkr` (nothing consumes it yet: enabling it also needs new code) |
| Reward base (subtotal vs cash paid) | subtotal | `supabase/migrations/005_financial_core.sql`: `create_order_secure`, where `reward_amount` is computed (`round(v_subtotal * v_reward_pct / 100, 2)`) |
| Stacking order of deal / coupon / credit | additive on the items total | same function: `v_coupon_discount := round(v_subtotal * v_coupon_pct / 100, 2)` and the `v_remaining` line |
| No reward on fully-credit orders | enforced | `settle_order_payment`: `AND v_order.total > 0` |
| Coupon / reward expiry | none | would need a column + checks in `create_order_secure` and `settle_order_payment` |
| Refund of an already-spent reward | flag for owner | `refund_order`: the `needs_owner_review` branch |
| COD reward timing | when an admin verifies cash collected | `src/app/api/admin/orders/[id]/payment/route.ts` (verify action) -> `settle_order_payment` |

**Do not go live until you have ticked decisions 1-9 above.** The migration files are not applied to production, so
changing `005_financial_core.sql` now is free; after it is applied, change rules with a new migration instead.

---

## Worked examples (current defaults: 10% friend discount, 20% owner self-discount, 20% owner reward of subtotal)

### Example 1: Order of PKR 500 (Friend uses Owner's coupon, Cash on Delivery)
1. **Checkout (`create_order_secure`):**
   - Subtotal: **PKR 500**
   - Friend discount (10% of 500): **- PKR 50**
   - Payable total: **PKR 450**
   - Coupon status: `reserved` (cannot be used by anyone else while pending).
   - Owner reward balance change at checkout: **PKR 0** (unpaid orders never pay rewards).
2. **Admin verifies cash collected (`settle_order_payment`):**
   - Payment status becomes `verified`.
   - Coupon status becomes `redeemed`, `times_used = 1`, `is_active = false`.
   - Owner receives **PKR 100** (20% of PKR 500 subtotal) via `credit_ledger` (`type = 'referral_reward'`).
3. **If the order is cancelled before payment (`cancel_order_unpaid`):**
   - Coupon reservation becomes `released` (usable again). Owner receives **PKR 0**.

### Example 2: Order of PKR 1,000 (Friend uses Owner's coupon + PKR 200 existing account credit, JazzCash)
1. **Checkout (`create_order_secure`):**
   - Subtotal: **PKR 1,000**
   - Friend discount (10% of 1,000): **- PKR 100**
   - Remaining before credit: **PKR 900**
   - Account credit applied: **- PKR 200** (deducted atomically via `credit_ledger`, `type = 'credit_spent'`).
   - Payable total via JazzCash: **PKR 700**
   - Owner reward at checkout: **PKR 0**.
2. **Customer uploads screenshot** -> payment status becomes `proof_submitted`. Still **PKR 0** reward.
3. **Admin verifies JazzCash receipt of PKR 700 (`settle_order_payment`):**
   - Owner receives **PKR 200** (20% of PKR 1,000 subtotal; **UNCONFIRMED RULE #4**: if you prefer 20% of actual cash paid PKR 700 = PKR 140, change `reward_amount` in `005_financial_core.sql`).
4. **If Admin later refunds the order (`refund_order`):**
   - Friend's **PKR 200** spent credit is returned (`credit_refund`).
   - Owner's **PKR 200** reward is reversed (`reward_reversal`) if Owner still has >= PKR 200 balance; otherwise flagged `needs_owner_review` (never driven negative).

### Example 3: Order of PKR 2,000 (Owner redeems their OWN coupon vs. Friend paying 100% with credit)
- **Case 3a — Owner uses their own coupon (self-redemption, UNCONFIRMED RULE #3):**
  - Subtotal: **PKR 2,000**
  - Owner self-discount (20% of 2,000): **- PKR 400**
  - Payable total: **PKR 1,600**
  - Referral reward after payment: **PKR 0** (self-use never mints a referral reward).
- **Case 3b — Friend uses Owner's coupon on PKR 2,000 order, and covers the remaining PKR 1,800 entirely with account credit:**
  - Subtotal: **PKR 2,000**, Friend discount: **- PKR 200**, Credit applied: **- PKR 1,800**, Payable total: **PKR 0**.
  - Payment method becomes `credit` and settles immediately.
  - Referral reward to Owner: **PKR 0** (because `total = 0`, preventing circular credit-to-reward farming; **UNCONFIRMED RULE #6**).
