import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface CartLine {
  key: string
  qty: number
}

/**
 * Authoritative cart subtotal from database prices (exact id / exact slug lookups only).
 * Used for coupon previews; checkout itself prices inside create_order_secure().
 * Returns null if any line cannot be resolved to an active product.
 */
export async function priceCart(service: SupabaseClient, lines: CartLine[]): Promise<number | null> {
  if (lines.length === 0 || lines.length > 30) return null
  const uuidKeys = lines.map((l) => l.key).filter((k) => uuidRe.test(k))
  const slugKeys = lines.map((l) => l.key).filter((k) => !uuidRe.test(k))
  if (slugKeys.some((k) => !/^[A-Za-z0-9_-]{1,100}$/.test(k))) return null

  const filters = [
    uuidKeys.length ? `id.in.(${uuidKeys.join(',')})` : null,
    slugKeys.length ? `legacy_slug.in.(${slugKeys.map((s) => `"${s}"`).join(',')})` : null,
  ].filter(Boolean)
  const { data, error } = await service.from('food_items').select('id, legacy_slug, price, status').or(filters.join(','))
  if (error || !data) return null

  let subtotal = 0
  for (const line of lines) {
    if (!Number.isInteger(line.qty) || line.qty < 1 || line.qty > 20) return null
    const product = data.find((p) => p.id === line.key || p.legacy_slug === line.key)
    if (!product || product.status !== 'active') return null
    subtotal += Math.round(Number(product.price) * 100) * line.qty
  }
  return subtotal / 100
}

