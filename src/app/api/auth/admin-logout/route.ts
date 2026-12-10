import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { handleUnexpected } from '@/lib/security/errors'

/** Ends the Supabase session (global scope revokes refresh tokens on every device). */
export async function POST() {
  try {
    const supabase = await createClient()
    await supabase.auth.signOut({ scope: 'global' })
    const response = NextResponse.json({ message: 'Signed out' }, { headers: { 'Cache-Control': 'no-store' } })
    // Clear any leftover legacy cookie from the retired shared-secret mechanism.
    response.cookies.set('admin_key', '', { maxAge: 0, path: '/' })
    return response
  } catch (err) {
    return handleUnexpected(err, 'admin-logout')
  }
}
