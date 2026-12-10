import { NextResponse } from 'next/server'

/**
 * RETIRED. The shared-secret administrator login (ADMIN_SECRET_KEY -> admin_key cookie) was removed.
 * Administrators now sign in with their personal account + TOTP MFA, and are authorised from
 * the `admin_users` table. See security/ADMIN_SECURITY_SETUP.md.
 */
export async function POST() {
  return NextResponse.json(
    { error: 'This sign-in method has been retired. Sign in with your administrator account.' },
    { status: 410, headers: { 'Cache-Control': 'no-store' } }
  )
}
