import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { isRequestOriginAllowed } from '@/lib/security/origin'

/**
 * Defense in depth only. Real authorization happens inside every route handler / server page.
 *  1. CSRF: reject cross-origin state-changing API requests.
 *  2. Administrative surfaces are never cached.
 */
export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl

  if (pathname.startsWith('/api/')) {
    const allowed = isRequestOriginAllowed({
      method: request.method,
      pathname,
      origin: request.headers.get('origin'),
      referer: request.headers.get('referer'),
      host: request.headers.get('host'),
      forwardedHost: request.headers.get('x-forwarded-host'),
      forwardedProto: request.headers.get('x-forwarded-proto'),
      configuredAppUrl: process.env.NEXT_PUBLIC_APP_URL,
      isProduction: process.env.NODE_ENV === 'production',
    })
    if (!allowed) {
      return NextResponse.json({ error: 'Cross-origin request rejected.' }, { status: 403, headers: { 'Cache-Control': 'no-store' } })
    }
  }

  const response = NextResponse.next()
  if (pathname.startsWith('/admin') || pathname.startsWith('/api/admin')) {
    response.headers.set('Cache-Control', 'no-store, max-age=0')
  }
  return response
}

export const config = {
  matcher: ['/api/:path*', '/admin/:path*', '/admin'],
}

