import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { safeNextPath, trustedAppUrl } from '@/lib/security/auth-helpers'

/**
 * Landing route for Supabase e-mail links (signup confirmation, password recovery).
 * Exchanges the one-time code for a session, then redirects to an allow-listed same-site path.
 * The redirect base is the trusted configured origin, never a request header.
 */
export async function GET(request: NextRequest) {
  let base = ''
  try {
    base = trustedAppUrl()
  } catch {
    return new NextResponse('Service temporarily unavailable.', { status: 503 })
  }

  const code = request.nextUrl.searchParams.get('code')
  const next = safeNextPath(request.nextUrl.searchParams.get('next'), '/orders')

  if (code && code.length < 500) {
    try {
      const supabase = await createClient()
      const { error } = await supabase.auth.exchangeCodeForSession(code)
      if (!error) return NextResponse.redirect(`${base}${next}`)
    } catch {
      // fall through to the generic failure redirect
    }
  }
  return NextResponse.redirect(`${base}/login?error=link_invalid`)
}

