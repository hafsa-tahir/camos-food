# Payment security design

Payment state and order (fulfilment) state are **separate columns** and can no longer be confused.

```
payment_status : pending → proof_submitted → (under_review) → verified → refunded | partially_refunded
                           └────────────────────────────→ rejected | failed | cancelled
fulfilment_status : placed → confirmed → preparing → (ready) → (out_for_delivery) → delivered
                    any pre-delivery state → cancelled        (delivered and cancelled are final)
```
`orders.status` (legacy) is now a derived mirror of `fulfilment_status`, kept so the existing UI keeps working. New code never writes `paid` there.

Rules enforced **inside PostgreSQL functions** (not just in JavaScript):

* Only `settle_order_payment()` can set `verified`. It is callable by the server only (`service_role`), never by a customer.
* Changing fulfilment can never change payment (tested). Cancelling a **verified** order is refused (`use_refund`); use the refund action.
* `set_fulfilment_status()` enforces the transition matrix and re-checks that the actor is an active admin.
* All state changes are idempotent (repeat calls are no-ops) and recorded in `order_status_history`.

## Checkout (all methods)

`POST /api/orders` → authenticate → rate-limit (5/min) → strict Zod schema (**no price/total/status fields accepted; unknown keys are rejected**) →
daily-schedule availability check → `create_order_secure()`:

* exact product lookup by UUID or exact `legacy_slug` (no name/partial matching, no "first product" fallback; unknown → error),
* server-side price, deal validation (scope, minimum, dates, caps), coupon reservation (**self-redemption strictly prohibited**, 10% friend discount, 20% owner reward of original subtotal after verified payment), non-expired FIFO credit spend (`credit_lots` + `credit_allocations`, 90-day expiry),
* order + items + pending subscriptions + status history in **one transaction**,
* **idempotent**: same `(customer, idempotency_key)` is serialised with `pg_advisory_xact_lock` and checked against `orders.request_hash` (UNIQUE index) — double-click, retry, refresh or lost response never creates a second order or spends credit twice, and reusing a key with materially different contents is rejected with HTTP 409 (`idempotency_conflict`).

## JazzCash (manual verification)

1. Customer enters their transaction id (normalised, 6–40 chars `A-Z0-9_-`, unique among live payments) and picks a screenshot.
2. Order is created with `payment_status = pending` (money not yet confirmed).
3. The browser uploads the screenshot to `POST /api/orders/{id}/payment-proof`:
   auth → ownership check → rate-limit (10/h) → size ≤ 5 MB → file type decided by **magic bytes** (JPEG/PNG/WebP only; SVG/HTML/PDF rejected) →
   unguessable name `<customerId>/<orderId>/<uuid>.<ext>` → stored in the **private** bucket `payment-proofs` →
   existence re-checked → row in `payment_proofs` → order moves to `proof_submitted`.
   Only then does the API answer success; the checkout page clears the cart only after this. If the upload fails the user sees an error, the cart is kept, and retrying re-uses the same order (no duplicates).
4. Admin sees the order (`View proof` → **60-second signed URL**, access is audit-logged), compares with the real JazzCash account, enters the **amount actually received**, and clicks **Verify** (fresh MFA code required). A screenshot alone never verifies anything.
   `Reject` cancels the order and releases the coupon/credit. We do not claim an official JazzCash API integration; verification is manual.

## Cash on Delivery
Order stays `pending` (collection pending). When the driver has collected cash, an admin clicks **Verify payment** → `settle_order_payment()` (rewards issued then). Cancelling before collection releases holds.

## Stripe (optional)
* Disabled automatically if `STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET` are missing (JazzCash and COD are unaffected). A Checkout session is created **only** when the customer explicitly chose card payment.
* Redirect URLs come from `NEXT_PUBLIC_APP_URL`, never from request headers. Returning to the success URL does **not** mark anything paid. Checkout Session creation uses a per-order Stripe idempotency key (`camos-order-<order_id>`).
* Webhook: signature verified on the raw body → each `event.id` processed once (`webhook_events`, retried safely after partial failure) →
  settlement happens only if the session id, customer, **amount_total**, **currency = PKR** and `payment_status = paid` all match the stored order →
  `checkout.session.expired` / `async_payment_failed` release holds. Mismatches are recorded (`failed`) and never settled. If money arrives for an already-cancelled/expired order, the event is recorded `failed` (`paid_for_non_payable_order: manual refund required`) and acknowledged so Stripe does not retry forever.
* The card UI is not exposed in checkout today; the backend is ready if you enable it.

## Weekly subscriptions
Created as `pending_payment` (→ `pending_verification` when proof arrives). They become `active` **only inside** `settle_order_payment()`
(start date in Asia/Karachi). Cancel/reject/refund cancels them. Rows are tied to `customer_id` + `order_id`; duplicates per order/plan are impossible (unique index).
Failed inserts/updates return real errors — no more fabricated success objects.

## Proof privacy & retention
Proof images are never public, never logged, never returned in lists; only `payment_proofs` metadata + short-lived signed URLs for admins.
Suggested retention (owner to confirm): delete proof files 90 days after the order is delivered and reconciled
(Supabase Dashboard → Storage → `payment-proofs`, or a scheduled SQL/Edge function). Orphans (upload succeeded, DB insert failed) are removed immediately by the API; a periodic manual check for files without a `payment_proofs` row is recommended.

