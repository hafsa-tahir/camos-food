import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { handleUnexpected } from '@/lib/security/errors'
import { ADMIN_SESSION_COOKIE, adminSessionCookieOptions } from '@/lib/security/adminSession'

/** Ends both the signed admin session cookie and the Supabase Auth session (global scope). */
export async function POST() {
  try {
    const supabase = await createClient()
    await supabase.auth.signOut({ scope: 'global' })
    const response = NextResponse.json({ message: 'Signed out' }, { headers: { 'Cache-Control': 'no-store' } })
    response.cookies.set(ADMIN_SESSION_COOKIE, '', adminSessionCookieOptions(0))
    // Clear any leftover legacy cookie.
    response.cookies.set('admin_key', '', { maxAge: 0, path: '/' })
    return response
  } catch (err) {
    return handleUnexpected(err, 'admin-logout')
  }
}
