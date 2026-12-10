/**
 * Same-origin (CSRF) validation for cookie-authenticated, state-changing requests.
 * Pure functions (no framework imports) so they can be unit-tested directly.
 *
 * Browsers always attach an Origin header on cross-site POST/PUT/PATCH/DELETE. We accept the
 * request only if that origin equals the configured application origin, or the host the
 * request was addressed to (Host / X-Forwarded-Host). A site we do not control cannot forge
 * an Origin header from a victim's browser.
 */

export const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** Endpoints authenticated by something other than cookies (provider signatures). */
export const CSRF_EXEMPT_PATHS = ['/api/webhooks/stripe']

export function originFromUrl(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

export interface OriginCheckInput {
  method: string
  pathname: string
  origin: string | null
  referer: string | null
  host: string | null
  forwardedHost: string | null
  forwardedProto: string | null
  configuredAppUrl: string | undefined
  isProduction: boolean
}

export function isRequestOriginAllowed(input: OriginCheckInput): boolean {
  if (!UNSAFE_METHODS.has(input.method.toUpperCase())) return true
  if (CSRF_EXEMPT_PATHS.includes(input.pathname)) return true

  const requestOrigin = input.origin ?? originFromUrl(input.referer)
  if (!requestOrigin) {
    // Non-browser clients (curl, server-to-server) send no Origin. They carry no ambient cookie
    // credentials from a victim's browser, so they cannot be used for CSRF.
    return !input.isProduction ? true : false
  }

  const allowed = new Set<string>()
  const configured = originFromUrl(input.configuredAppUrl)
  if (configured) allowed.add(configured)

  const host = input.forwardedHost || input.host
  if (host) {
    const proto = input.forwardedProto || (input.isProduction ? 'https' : 'http')
    allowed.add(`${proto}://${host}`)
    if (!input.isProduction) {
      allowed.add(`http://${host}`)
      allowed.add(`https://${host}`)
    }
  }
  return allowed.has(requestOrigin)
}

