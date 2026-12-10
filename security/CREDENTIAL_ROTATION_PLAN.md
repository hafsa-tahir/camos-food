# Credential exposure incident: containment and rotation plan

**Status: OWNER ACTION REQUIRED. Nothing in this document has been executed. No credential was rotated, changed or
re-issued by the engineering work.**

## 1. What was exposed, and how

While the security work was being carried out, the AI coding assistant read the local, git-ignored file `.env.local`
and some of its contents appeared in the assistant's tool output (i.e. the conversation transcript stored by the
development tool). The file was **never committed** (git history, working tree and build output were scanned, see
`security/SECURITY_TEST_REPORT.md`). Exposure is therefore limited to: whoever can read that transcript (your
machine/profile, and the AI provider's logging for that session).

Because the whole file was read, treat **every secret-class value in it** as exposed. Classification of what that
file contains (types only, values are deliberately not repeated anywhere):

| Variable | Kind (verified by decoding the token header/payload locally) | Sensitivity | Rotate? |
|---|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | project URL | public | no |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | **legacy JWT** key, `role = anon` | public by design (ships in the browser) | only as a side effect of §3 option B |
| `SUPABASE_SERVICE_ROLE_KEY` | **legacy JWT** key, `role = service_role`, long expiry | **CRITICAL** - bypasses all RLS: full read/write of every table, storage and auth admin API | **YES, immediately** |
| `ADMIN_SECRET_KEY` | shared admin password (retired mechanism) | **HIGH** while the old deployed code still accepts it | **YES** (and delete the variable) |
| `ADMIN_EMAIL` | an e-mail address | low | delete the variable |
| `STRIPE_SECRET_KEY` | Stripe **test-mode** secret key | medium (test mode only; cannot move real money) | roll it if it is a real test key; ignore if it was a placeholder |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signing secret | medium (lets someone forge webhooks to the endpoint it belongs to) | roll it if it is real |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | placeholder | public | no |
| Database password | **not present** in `.env.local` | - | no (not exposed) |

Key format finding: the project uses the **legacy JWT-based API keys** (the anon and service_role keys are both
JWTs signed with the project's JWT secret), not the newer independent `sb_publishable_` / `sb_secret_` keys.
That matters for how to rotate (next section).

## 2. Containment first (≈10 minutes, no code deploy needed)

1. **Remove the shared admin password mechanism from production**: in Vercel delete `ADMIN_SECRET_KEY` and
   `ADMIN_EMAIL`. (The currently deployed *old* code treats `ADMIN_SECRET_KEY` as the admin login. Until the new
   code is deployed, deleting it will lock the old admin page out, which is the point; do this only after you have
   confirmed you can reach the Supabase dashboard and have the new admin provisioned per
   `security/ADMIN_SECURITY_SETUP.md`, **or** accept a short admin outage.)
2. Check the Supabase dashboard **Logs / Auth logs** for activity you do not recognise since the exposure.
3. Do **not** paste the old keys anywhere else.

## 3. Rotating the Supabase service-role key (choose ONE option)

### Option A (recommended): move to the new independent API keys, then disable the legacy keys
Benefits: rotating a secret key later no longer invalidates users' sessions; the legacy service-role key becomes
useless the moment you disable legacy keys.

1. Supabase dashboard → **Project Settings → API Keys**. Create a **new secret key** (`sb_secret_…`) and, if offered,
   a **publishable key** (`sb_publishable_…`). (UI wording may differ slightly; if your project does not show
   these, use Option B.)
2. Vercel → Project → Settings → Environment Variables: set
   `SUPABASE_SERVICE_ROLE_KEY` = the new secret key, and `NEXT_PUBLIC_SUPABASE_ANON_KEY` = the new publishable key
   (the application reads these two variable names regardless of key format; installed `@supabase/supabase-js`
   is 2.117 and `@supabase/ssr` 0.12.7, which support the new key formats, **but this was not tested against a real
   project from here, so test the swap on a staging/preview deployment first**).
3. **Redeploy** the application (environment changes only apply to new deployments; `NEXT_PUBLIC_*` values are
   baked into the browser bundle at build time, so a rebuild is required, not just a restart).
4. Verify (§5). Only then: dashboard → API Keys → **disable the legacy `anon` / `service_role` keys**.
5. Rotate/regenerate nothing else.

Impact: no effect on existing customer sessions (they are signed with the JWT secret, which is not changed).
Brief window between deploy and disabling legacy keys where both work: that is intentional (zero downtime).

### Option B: rotate the project JWT secret (invalidates the leaked key, but is disruptive)
1. Dashboard → **Project Settings → JWT** (or API) → **generate a new JWT secret**. The old anon and service_role
   JWTs stop working immediately and new ones are issued.
2. Copy the new `anon` and `service_role` keys into Vercel (`NEXT_PUBLIC_SUPABASE_ANON_KEY`,
   `SUPABASE_SERVICE_ROLE_KEY`), redeploy.
3. Expect: **every logged-in customer and administrator is signed out** (all existing access tokens become
   invalid) and must sign in again; the site is broken (API 401/500) between the secret change and the completed
   redeploy, so do it at the quietest hour and have the Vercel env values ready *before* you click rotate.
   Administrators will also need to pass TOTP again.

## 4. Other secrets

| Secret | How to rotate | Impact |
|---|---|---|
| `ADMIN_SECRET_KEY` | Not rotate: **delete** (feature removed in the hardened code) | none after hardening |
| Stripe secret key | Stripe dashboard (test mode) → Developers → API keys → **Roll key** | update `STRIPE_SECRET_KEY` in Vercel + redeploy; test checkouts started before the roll may fail |
| Stripe webhook secret | Dashboard → Webhooks → endpoint → **Roll secret** | update `STRIPE_WEBHOOK_SECRET`, redeploy; until then webhooks are rejected (Stripe retries for up to 3 days) |
| Database password | not exposed → leave | none |
| GitHub / Vercel tokens | not exposed → leave | none |

Avoid unnecessary rotation: do **not** rotate the database password or the Supabase organisation/account
credentials.

## 5. Verify after rotating (no secret values needed)

1. `GET https://<site>/api/menu` returns data (server can still use the service key).
2. A customer can sign in and `GET /api/profile` works (anon/publishable key + sessions OK).
3. Sign in as administrator → dashboard loads (service key + `admin_users` lookup OK).
4. Try the **old** service-role key against `https://<project>.supabase.co/rest/v1/customers?select=id&limit=1`
   (`apikey` + `Authorization: Bearer <old key>`): it must now answer 401/permission error. If it still returns
   rows, the old key is still valid: finish step 4 of option A (disable legacy keys) or option B.
5. Re-run the repository checks: `node scripts/secret-scan.mjs` and, after `next build`, `node scripts/scan-build.mjs`.

## 6. Prevent a repeat

* `.env.local` stays git-ignored (`.gitignore` already covers `.env*` except `.env.example`).
* Do not ask an assistant or paste into any chat tool the contents of `.env*` files; give variable **names** only.
* Long term: keep production secrets only in Vercel's encrypted environment variables, not on developer disks.
* `scripts/scan-build.mjs` checks the production build output for these values and for any `service_role` JWT.
