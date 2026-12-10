import { createHash, randomBytes } from 'node:crypto'

/** Pure helpers (no framework imports) so they are directly unit-testable. */

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

/** Stable, non-reversible token for rate-limit keys so raw e-mails are not stored. */
export function hashKey(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

/** Cryptographically secure random string from an unambiguous alphabet (rejection sampling, no modulo bias). */
export function secureRandomCode(length: number, alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'): string {
  const out: string[] = []
  const max = Math.floor(256 / alphabet.length) * alphabet.length
  while (out.length < length) {
    const bytes = randomBytes(length * 2)
    for (const b of bytes) {
      if (b < max && out.length < length) out.push(alphabet[b % alphabet.length])
    }
  }
  return out.join('')
}

/** Only same-site relative paths from an allow-list may be used as post-login destinations. */
export function safeNextPath(next: string | null | undefined, fallback = '/orders'): string {
  const allowed = ['/orders', '/admin', '/coupons', '/cart/checkout', '/reset-password', '/menu', '/']
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return fallback
  const path = next.split('?')[0]
  return allowed.includes(path) ? next : fallback
}

