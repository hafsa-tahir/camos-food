# Security policy

## Reporting a vulnerability
Please **do not** open a public issue. E-mail the site owner (the address in the repository profile / your internal
contact list) with: what you found, steps to reproduce, and impact. We aim to acknowledge within 3 working days.
Do not access other customers' data, run denial-of-service tests, or test against production payment flows.

## Ongoing maintenance (checklist)
* **Weekly**: review `admin_audit_logs`; check `payment_needs_review` orders; check `coupon_redemptions.reward_reversal_status = 'needs_owner_review'`.
* **Monthly**: `npm audit` and update dependencies (`npm run test` must stay green); review Supabase Auth logs for bursts of failures.
* **On staff change**: suspend the person in `admin_users` (`is_active = false`) the same day.
* **Quarterly**: rotate the Supabase service-role key and (if used) Stripe keys; test the admin recovery procedure.
* **Never**: commit `.env*` (only `.env.example`), expose the service-role key to the browser, add a "convenience" admin bypass, or edit balances directly (use `admin_adjust_credit`).
* **Tests**: `npm run typecheck && npx eslint src && npm run test:all` — includes unit tests, static guards, migration integrity guards, PGlite tests, real-PostgreSQL concurrency/RLS/migration tests, HTTP/auth/payment tests, and Chrome browser smoke tests. Mutation checks run on isolated copies via `node scripts/mutation-check.mjs`.

See `security/` for design documents and the deployment checklist.

