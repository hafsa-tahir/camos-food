# Administrator security setup

Administrator access is decided **only** by the `admin_users` table, keyed by your verified, immutable
Supabase Auth **user UUID**, plus **TOTP multi-factor authentication**. Nothing else grants admin access:
not a shared password, not an e-mail address, not user metadata, not a hidden link.

> The old mechanism (`ADMIN_SECRET_KEY`, `x-admin-key`, the `admin_key` cookie, hard-coded e-mail lists, the
> "Admin Dashboard" navbar link) has been removed from the code. `/api/auth/admin-login` now returns **410 Gone**.

## 1. Provision the first owner (one time, done by you)

1. Make sure the owner account exists as a **normal, e-mail-confirmed customer account**
   (sign up on the site, click the confirmation link, sign in once).
   Use a strong unique password. *Do not reuse the old `ADMIN_SECRET_KEY` value.*
2. Supabase Dashboard → **Authentication → Users** → find your account → copy its **User UID** (a UUID).
3. Supabase Dashboard → **SQL Editor** → run (replace the UUID):

   ```sql
   INSERT INTO public.admin_users (user_id, role, is_active)
   VALUES ('00000000-0000-0000-0000-000000000000', 'owner', TRUE);
   ```
   This runs in the SQL editor as the database owner. There is deliberately **no** web endpoint that can do this.
   The insert is written to `admin_audit_logs` automatically.
4. Verify: `SELECT user_id, role, is_active FROM public.admin_users;`

Roles: `owner` and `administrator` (full dashboard), `staff` (view orders/subscriptions and move fulfilment only).
Refunds, payment verification and payment rejection require `administrator` or above **and** a fresh MFA code.

## 2. Enrol MFA (authenticator app)

1. Sign in on the site normally, then open `/admin`.
2. You are redirected to `/admin-mfa`. Scan the QR code with an authenticator app
   (Google Authenticator, Authy, 1Password, Microsoft Authenticator…), enter the 6-digit code.
3. Your session is now "AAL2" and `/admin` opens. The server re-checks this on every `/admin` page load
   and every `/api/admin/*` call. In production MFA **cannot** be disabled by an environment variable.
4. **Save your authenticator secret / back up the device.** See recovery below.

Sensitive actions (verify payment, reject payment, refund) additionally ask for a fresh authenticator code if your
last verification is older than 15 minutes.

## 3. Verify it works

| Test | Expected |
|---|---|
| Open `/admin` in a private window, signed out | redirected to `/login?next=/admin` |
| Sign in as an ordinary customer, open `/admin` | 404 page (no admin UI or data in the response) |
| `curl https://your-site/api/admin/orders` (no cookie) | `401` |
| Customer session cookie calling `/api/admin/orders` | `403` |
| Owner signed in but no MFA yet | `/admin` → `/admin-mfa`; APIs return `401 mfa_required` |
| Owner with MFA | dashboard loads |
| Old cookie `admin_key=<anything>` or header `x-admin-key` | ignored (no effect) |

## 4. Revoke or suspend an administrator

```sql
-- suspend (keeps history):
UPDATE public.admin_users SET is_active = FALSE WHERE user_id = '<uuid>';
-- or remove:
DELETE FROM public.admin_users WHERE user_id = '<uuid>';
```
Effect is immediate for the next request. To also kill their open sessions: Supabase → Authentication → Users →
the user → **Sign out** / or ban the user.

## 5. Lost phone / recovery

Supabase MFA factors can be removed by a project owner: Dashboard → Authentication → Users → user → **Factors**
→ delete the TOTP factor, then sign in and enrol again at `/admin-mfa`. Only someone with access to your Supabase
project can do this, which is the intended recovery path. Keep a second owner account (also in `admin_users`)
with its own authenticator so one lost phone never locks you out.

## 6. Retire the legacy mechanism safely (order matters)

1. Complete steps 1–3 above on the **new** deployment/staging and confirm you can reach `/admin`.
2. Only then remove `ADMIN_SECRET_KEY` and `ADMIN_EMAIL` from Vercel (the new code never reads them).
3. **Rotate** the old `ADMIN_SECRET_KEY` value anywhere else it was used, and change the password of any account
   that used it as its password (the old login endpoint accepted it as the account password).
4. Do not disable the old deployment's admin access in production until step 1 succeeds.

## 7. Where the controls live

| Concern | Code |
|---|---|
| Server-side page gate | `src/app/admin/layout.tsx` → `checkAdmin()` |
| API gate (every admin route) | `requireAdmin()` in `src/lib/security/admin.ts` |
| MFA page | `src/app/admin-mfa/` |
| Audit trail | `admin_audit_logs` (append-only; triggers block UPDATE/DELETE) |
| Static regression test | `tests/unit/static-guards.test.mjs` fails the build if an admin route lacks `requireAdmin()` |

