/**
 * Payment proof image validation. Pure (no framework imports) so it is unit-testable.
 * The file type is decided by the file's CONTENT (magic bytes), never by the client-supplied
 * name or Content-Type header. SVG / HTML / PDF / executables are never accepted.
 */
export type ProofMime = 'image/jpeg' | 'image/png' | 'image/webp'

export const MAX_PROOF_BYTES = 5 * 1024 * 1024
export const PAYMENT_PROOF_BUCKET = 'payment-proofs'

export function detectImageType(bytes: Uint8Array): { mime: ProofMime; ext: 'jpg' | 'png' | 'webp' } | null {
  if (bytes.length < 12) return null
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' }
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (png.every((b, i) => bytes[i] === b)) return { mime: 'image/png', ext: 'png' }
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.slice(from, to))
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' }
  return null
}

/** JazzCash transaction references: length + charset restricted, normalised to upper-case. */
export function normalizePaymentReference(raw: string): string | null {
  const value = raw.trim().replace(/\s+/g, '').toUpperCase()
  if (value.length < 6 || value.length > 40) return null
  if (!/^[A-Z0-9_-]+$/.test(value)) return null
  return value
}

/** Storage object name: unpredictable, no user-controlled path segments. */
export function buildProofPath(customerId: string, orderId: string, random: string, ext: string): string {
  const uuid = /^[0-9a-f-]{36}$/i
  if (!uuid.test(customerId) || !uuid.test(orderId) || !/^[0-9a-f-]{36}$/i.test(random) || !['jpg', 'png', 'webp'].includes(ext)) {
    throw new Error('invalid proof path inputs')
  }
  return `${customerId}/${orderId}/${random}.${ext}`
}
