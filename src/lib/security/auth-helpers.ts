import 'server-only'
import { ConfigurationError } from '@/lib/supabase/server'

export { normalizeEmail, hashKey, secureRandomCode, safeNextPath } from '@/lib/security/pure'

/** Trusted, server-configured application origin (never derived from request headers). */
export function trustedAppUrl(): string {
  const raw = process.env.NEXT_PUBLIC_APP_URL
  if (!raw) throw new ConfigurationError('NEXT_PUBLIC_APP_URL is not configured')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ConfigurationError('NEXT_PUBLIC_APP_URL is not a valid URL')
  }
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
    throw new ConfigurationError('NEXT_PUBLIC_APP_URL must be https in production')
  }
  return url.origin
}
