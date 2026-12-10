# Coupon and reward business rules (OWNER-APPROVED)

All rules live in **one file**: `src/lib/rewards/config.ts` and are enforced atomically inside PostgreSQL by
`supabase/migrations/009_approved_reward_rules.sql`. Percentages and PKR amounts are separate, explicitly named values.

## Officially approved business rules (FINAL)

| # | Rule | Approved Value / Policy | Enforcement Location |
|---|---|---|---|
| 1 | **Friend referral discount** | **10%** of the original order subtotal | `REWARD_CONFIG.friendDiscountPercent`, `create_order_secure()` |
| 2 | **Coupon owner referral reward** | **20%** of the referred order's **original subtotal**, issued only after verified payment settlement | `REWARD_CONFIG.ownerRewardPercentOfSubtotal`, `settle_order_payment()` |
| 3 | **Self-redemption** | **STRICTLY PROHIBITED** (by immutable Supabase Auth `user_id`) | `create_order_secure()` (`ERR:self_redemption_not_allowed`) & `/api/coupons/validate` |
| 4 | **Signup reward** | **DISABLED** (PKR 0; signup never issues credit or consumes coupons) | `REWARD_CONFIG.signupReferralRewardPkr = 0`, `/api/auth/signup` |
| 5 | **Reward calculation basis** | **Original order subtotal** (before deal discounts, coupon discounts, or credits) | `create_order_secure()` (`round(v_subtotal * v_reward_pct / 100, 2)`) |
| 6 | **Coupon + promotional deal stacking** | **ALLOWED** (additive, capped at subtotal; payable total never negative) | `create_order_secure()` |
| 7 | **Coupon + existing reward credit stacking** | **ALLOWED** (non-expired credits applied after discounts, FIFO earliest-expiry first) | `create_order_secure()` + `_spend_credit_fifo()` |
| 8 | **Individual reward credit expiration** | **90 days** after issuance per individual lot (`credit_lots` + `credit_allocations`) | `_issue_credit_lot()`, `reconcile_expired_credits()` |
| 9 | **Refunds involving already-spent rewards** | **Manual administrator review** (`needs_owner_review` + `unrecovered_reward_amount`); never deducts unrelated credits or creates negative balances | `complete_refund()` |
| — | **Single-use coupons** | `max_uses = 1`; atomic reservation + row lock | `coupons` + `coupon_redemptions` |
| — | **Zero-cash / 100% credit orders** | Do **not** generate referral rewards (prevents circular credit farming) | `settle_order_payment()` (`v_order.total > 0`) |

## Credit-lot architecture & expiration mechanics

1. **Issuance (`_issue_credit_lot`):** Every reward credit (or positive admin adjustment) creates both an append-only `credit_ledger` row and a `credit_lots` row with `expires_at = issued_at + interval '90 days'`.
2. **FIFO spending (`_spend_credit_fifo`):** Checkout locks the customer row, immediately reconciles overdue lots via `reconcile_expired_credits(p_customer)`, and spends active non-expired lots ordered by **`expires_at ASC, issued_at ASC, id ASC`** (earliest-expiring first). Every slice is recorded in `credit_allocations`.
3. **Immediate expiry:** Expired credits become unspendable the instant `expires_at <= now()`, even if scheduled cleanup has not run. Expiration creates an idempotent `'expiration'` ledger entry (`idempotency_key = 'expire:' || lot.id::text`) and never double-expires or deletes history.
4. **Optional scheduled batch cleanup (`pg_cron`):** If `pg_cron` is enabled on your Supabase plan, you may schedule a daily batch job (no paid external service needed):
   ```sql
   SELECT cron.schedule('camos-expire-credits', '5 19 * * *', $$SELECT public.reconcile_expired_credits(NULL, 500);$$);
   ```
   *(19:05 UTC = 00:05 Asia/Karachi.)* Opportunistic reconciliation before every financial operation ensures correctness even without cron.

## Edge-case policies for owner confirmation before production migration

*(The 9 core business rules above are final and approved. Only the two migration/expiration edge cases below remain for owner confirmation.)*

1. **Legacy historical balances (pre-migration 009):** Existing customer balances lack reliable historical issuance dates. Migration `009` preserves 100% of every existing balance and gives it a full **90-day validity window starting from the production migration timestamp** (`source = 'opening_balance'`). Confirm before running `009` on production.
2. **Credit that expires while an order is pending/refunded:** Cancelling or refunding restores each allocation to its **original `credit_lots` row** with its **original `expires_at`** (never restarting 90 days). If that original lot has already passed its 90-day expiry while the order was pending, it is **not** restored as spendable credit (an auditable release + expiration pair is recorded). Confirm if you want this strict policy or a grace window.

---

## Worked financial examples

### 1. PKR 500 order (Friend uses Owner's coupon, Cash on Delivery)
- Original subtotal: **PKR 500**
- Friend referral discount (10%): **- PKR 50** → Payable: **PKR 450**
- At checkout: coupon `reserved`, Owner reward: **PKR 0**.
- After Admin verifies cash collected: coupon `redeemed`, Owner receives a **PKR 100** `credit_lots` entry (20% of PKR 500 subtotal) expiring in **90 days**.

### 2. PKR 1,000 order (Friend uses Owner's coupon, JazzCash)
- Original subtotal: **PKR 1,000**
- Friend referral discount (10%): **- PKR 100** → Payable: **PKR 900**
- Customer uploads proof (`proof_submitted`) → Owner reward still **PKR 0**.
- Admin verifies PKR 900 received → Owner receives **PKR 200** (20% of PKR 1,000 original subtotal), valid 90 days.

### 3. PKR 2,000 order (Owner tries self-redemption vs. Friend redeems)
- **Owner attempts to use own code:** **REJECTED** (`HTTP 400`, `"You cannot use your own referral coupon. Share it with a friend to earn rewards."`). Coupon stays active; no discount; no balance change.
- **Friend uses Owner's code:** Friend pays **PKR 1,800** (-10% = PKR 200). After verified payment, Owner earns **PKR 400** (20% of PKR 2,000 original subtotal), valid 90 days.

### 4. Promotional deal + referral coupon stacking (PKR 1,000 order)
- Original subtotal: **PKR 1,000**
- Eligible storewide promotional deal: **- PKR 100**
- Friend referral coupon (10% of PKR 1,000): **- PKR 100**
- Payable total: **PKR 800**
- After verified payment: Owner earns **PKR 200** (20% of original PKR 1,000 subtotal).

### 5. Promotional deal + coupon + reward credit stacking (PKR 1,000 order)
- Original subtotal: **PKR 1,000**
- Promotional deal: **- PKR 100**; Friend coupon (10%): **- PKR 100** → Remaining payable: **PKR 800**
- Customer applies **PKR 200** of existing non-expired reward credit → Final payable: **PKR 600**
- After verified payment: Owner earns **PKR 200** (20% of original PKR 1,000 subtotal).

### 6. Individual 90-day reward expiration
- Day 1: Customer earns **PKR 200** (Lot A, expires Day 91).
- Day 30: Customer earns **PKR 150** (Lot B, expires Day 120).
- Day 91: Lot A expires immediately (**PKR 200** deducted via `'expiration'` ledger entry; status `'expired'`). Customer's available balance is now **PKR 150** (Lot B remains untouched until Day 120).

### 7. Partial credit spending (FIFO earliest-expiry first)
- Customer holds Lot A (**PKR 100**, expires in 10 days) and Lot B (**PKR 150**, expires in 80 days) → Total PKR 250.
- Customer spends **PKR 120** on an order: **PKR 100** is taken from Lot A (now `spent`, remaining 0) and **PKR 20** from Lot B (still `active`, remaining **PKR 130**, still expiring in 80 days).

### 8. Refund after referral reward has already been spent
- Friend's PKR 1,000 order settles → Owner earns Lot R (**PKR 200**).
- Owner spends **PKR 120** of Lot R (PKR 80 remains on Lot R) and also holds **PKR 500** of unrelated credit.
- Friend's order is refunded (two-step `request_refund` → `complete_refund`):
  - Only the **PKR 80** unspent remainder of Lot R is reversed (`reward_reversal`).
  - Owner's unrelated **PKR 500** is **untouched**; balance stays **PKR 500** (never negative).
  - `coupon_redemptions` records `reward_reversal_status = 'needs_owner_review'` and `unrecovered_reward_amount = 120.00` for manual administrator review.
  - If Lot R had already **expired** before the refund, **PKR 0** is deducted (`reward_reversal_status = 'already_expired'`) so it is never deducted twice.
