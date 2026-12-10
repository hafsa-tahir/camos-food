import 'server-only'
import { createServerClient } from '@supabase/ssr'
import { createClient as createSupabaseJsClient } from '@supabase/supabase-js'
import { cookies } from 'next/headers'

/**
 * Server-only Supabase access.
 *
 * - `createClient()`        : user-scoped (anon key + the caller's session cookies). Respects RLS.
 * - `createServiceClient()` : service role. BYPASSES RLS. Only call this AFTER the caller has been
 *                             authenticated and the specific operation has been authorised.
 *
 * There are no placeholder credentials: if configuration is missing the request fails
 * with a ConfigurationError (mapped to HTTP 503) instead of silently talking to a fake endpoint.
 */

export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigurationError'
  }
}

function requireConfig(name: string): string {
  const value = process.env[name]
  if (!value || value.length < 10) {
    throw new ConfigurationError(`Missing required environment variable: ${name}`)
  }
  return value
}

export async function createClient() {
  const url = requireConfig('NEXT_PUBLIC_SUPABASE_URL')
  const anonKey = requireConfig('NEXT_PUBLIC_SUPABASE_ANON_KEY')
  const cookieStore = await cookies()

  return createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll()
      },
      setAll(cookiesToSet) {
        try {
          cookiesToSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options))
        } catch {
          // Called from a Server Component: cookies are read-only there. Safe to ignore.
        }
      },
    },
  })
}

export async function createServiceClient() {
  const url = requireConfig('NEXT_PUBLIC_SUPABASE_URL')
  const serviceKey = requireConfig('SUPABASE_SERVICE_ROLE_KEY')

  return createSupabaseJsClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
}
