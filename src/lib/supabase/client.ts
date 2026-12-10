import { createBrowserClient } from '@supabase/ssr'

// Public (publishable) values only. The service-role key must never be referenced in browser code.
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || ''

export function isSupabaseConfigured(): boolean {
  return SUPABASE_URL.startsWith('http') && SUPABASE_ANON_KEY.length > 20
}

export function createClient() {
  if (!isSupabaseConfigured()) {
    // No fake endpoints: fail loudly so a mis-configured deployment is noticed immediately.
    throw new Error('Supabase is not configured (NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY).')
  }
  return createBrowserClient(SUPABASE_URL, SUPABASE_ANON_KEY)
}
