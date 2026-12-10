import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { isRequestOriginAllowed } from '../../src/lib/security/origin.ts'
import { secureRandomCode, safeNextPath, hashKey, normalizeEmail } from '../../src/lib/security/pure.ts'
import { detectImageType, normalizePaymentReference, buildProofPath, MAX_PROOF_BYTES } from '../../src/lib/payments/proof.ts'
import {
  isSafeImageUrl, menuCreateSchema, menuUpdateSchema, dealCreateSchema, dealUpdateSchema,
  paymentActionSchema, subscriptionUpdateSchema, fulfilmentSchema,
} from '../../src/lib/validation.ts'
import { getDishAvailability, getPakistanDateString } from '../../src/lib/schedule.ts'

const base = {
  method: 'POST', pathname: '/api/orders', origin: 'https://www.camosfoods.com', referer: null,
  host: 'www.camosfoods.com', forwardedHost: null, forwardedProto: 'https',
  configuredAppUrl: 'https://www.camosfoods.com', isProduction: true,
}

describe('CSRF / origin validation', () => {
  test('same-origin POST is allowed', () => assert.equal(isRequestOriginAllowed(base), true))
  test('cross-site POST is rejected', () => assert.equal(isRequestOriginAllowed({ ...base, origin: 'https://evil.example' }), false))
  test('look-alike origin is rejected', () => {
    assert.equal(isRequestOriginAllowed({ ...base, origin: 'https://www.camosfoods.com.evil.example' }), false)
    assert.equal(isRequestOriginAllowed({ ...base, origin: 'http://www.camosfoods.com' }), false)
  })
  test('browser request with no Origin falls back to Referer', () => {
    assert.equal(isRequestOriginAllowed({ ...base, origin: null, referer: 'https://www.camosfoods.com/cart' }), true)
    assert.equal(isRequestOriginAllowed({ ...base, origin: null, referer: 'https://evil.example/x' }), false)
  })
  test('production: unsafe request with neither Origin nor Referer is rejected', () => {
    assert.equal(isRequestOriginAllowed({ ...base, origin: null, referer: null }), false)
  })
  test('GET is never blocked; Stripe webhook is exempt (signature-authenticated)', () => {
    assert.equal(isRequestOriginAllowed({ ...base, method: 'GET', origin: 'https://evil.example' }), true)
    assert.equal(isRequestOriginAllowed({ ...base, pathname: '/api/webhooks/stripe', origin: null }), true)
  })
  test('PUT / PATCH / DELETE are protected too', () => {
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      assert.equal(isRequestOriginAllowed({ ...base, method, origin: 'https://evil.example' }), false)
    }
  })
})

describe('secure helpers', () => {
  test('coupon codes are unique, correct length, unambiguous alphabet', () => {
    const seen = new Set()
    for (let i = 0; i < 2000; i++) {
      const c = secureRandomCode(6)
      assert.match(c, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/)
      seen.add(c)
    }
    assert.ok(seen.size > 1990, 'collisions should be extremely rare for 2000 draws')
  })
  test('safeNextPath blocks open redirects', () => {
    for (const bad of ['//evil.example', 'https://evil.example', '/\\evil.example', 'javascript:alert(1)', '/not-allowed', '']) {
      assert.equal(safeNextPath(bad), '/orders', bad)
    }
    assert.equal(safeNextPath('/admin'), '/admin')
    assert.equal(safeNextPath('/reset-password'), '/reset-password')
  })
  test('email normalisation + rate-limit key hashing', () => {
    assert.equal(normalizeEmail('  Foo@Example.COM '), 'foo@example.com')
    assert.equal(hashKey('a@b.c'), hashKey('a@b.c'))
    assert.notEqual(hashKey('a@b.c'), hashKey('a@b.d'))
    assert.equal(hashKey('a@b.c').includes('a@b.c'), false)
  })
})

describe('payment proof validation', () => {
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1])
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
  const webp = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50])
  const enc = (s) => new TextEncoder().encode(s.padEnd(32, ' '))

  test('detects real jpeg / png / webp by content', () => {
    assert.equal(detectImageType(jpeg)?.mime, 'image/jpeg')
    assert.equal(detectImageType(png)?.mime, 'image/png')
    assert.equal(detectImageType(webp)?.mime, 'image/webp')
  })
  test('rejects svg, html, php, pdf, exe and tiny files regardless of claimed type', () => {
    for (const body of ['<svg xmlns="http://www.w3.org/2000/svg"></svg>', '<html><script>alert(1)</script>', '<?php system($_GET[1]); ?>', '%PDF-1.7 ...', 'MZ\u0090\u0000\u0003 exe']) {
      assert.equal(detectImageType(enc(body)), null, body)
    }
    assert.equal(detectImageType(Uint8Array.from([0xff, 0xd8])), null)
  })
  test('size cap is 5 MB', () => assert.equal(MAX_PROOF_BYTES, 5 * 1024 * 1024))
  test('payment reference normalisation: charset + length enforced, duplicates collapse case', () => {
    assert.equal(normalizePaymentReference(' tid-123 456 '), 'TID-123456')
    assert.equal(normalizePaymentReference('abc12'), null)
    assert.equal(normalizePaymentReference('x'.repeat(41)), null)
    assert.equal(normalizePaymentReference("12345678'; DROP TABLE orders;--"), null)
    assert.equal(normalizePaymentReference('<script>alert(1)</script>'), null)
  })
  test('storage path is built only from UUIDs (no traversal)', () => {
    const u = '11111111-1111-4111-8111-111111111111'
    assert.equal(buildProofPath(u, u, u, 'jpg'), `${u}/${u}/${u}.jpg`)
    assert.throws(() => buildProofPath('../../etc', u, u, 'jpg'))
    assert.throws(() => buildProofPath(u, u, u, 'php'))
  })
})

describe('admin input validation (mass assignment / unsafe values)', () => {
  const okItem = { name: 'Dish', price: 500, calories: 400 }
  test('image URLs: only safe sources', () => {
    for (const ok of ['/items/chicken-karahi.jpg', '/posters/x.jpg', 'https://images.unsplash.com/a.jpg', 'https://abc.supabase.co/storage/v1/x.png', 'data:image/jpeg;base64,/9j/4AAQ']) {
      assert.equal(isSafeImageUrl(ok), true, ok)
    }
    for (const bad of ['javascript:alert(1)', 'data:text/html;base64,PHNjcmlwdD4=', 'data:image/svg+xml;base64,PHN2Zz4=', '//evil.example/a.png', 'http://images.unsplash.com/a.jpg', 'https://evil.example/a.png', '/items/../../etc/passwd', '/etc/passwd', '']) {
      assert.equal(isSafeImageUrl(bad), false, bad)
    }
  })
  test('menu create rejects unknown / privileged fields and invalid values', () => {
    assert.equal(menuCreateSchema.safeParse(okItem).success, true)
    assert.equal(menuCreateSchema.safeParse({ ...okItem, id: 'x' }).success, false)
    assert.equal(menuCreateSchema.safeParse({ ...okItem, legacy_slug: 'x' }).success, false)
    assert.equal(menuCreateSchema.safeParse({ ...okItem, submitted_by: 'x' }).success, false)
    assert.equal(menuCreateSchema.safeParse({ ...okItem, price: -1 }).success, false)
    assert.equal(menuCreateSchema.safeParse({ ...okItem, image_url: 'javascript:alert(1)' }).success, false)
    assert.equal(menuUpdateSchema.safeParse({}).success, false)
    assert.equal(menuUpdateSchema.safeParse({ created_at: '2020-01-01' }).success, false)
  })
  test('deals: percentage cap, scope requirements, date order, unknown fields', () => {
    const deal = { title: 'Offer', discount_type: 'percentage', discount_value: 20, applies_to: 'storewide' }
    assert.equal(dealCreateSchema.safeParse(deal).success, true)
    assert.equal(dealCreateSchema.safeParse({ ...deal, discount_value: 150 }).success, false)
    assert.equal(dealCreateSchema.safeParse({ ...deal, discount_value: -5 }).success, false)
    assert.equal(dealCreateSchema.safeParse({ ...deal, applies_to: 'item' }).success, false)
    assert.equal(dealCreateSchema.safeParse({ ...deal, starts_at: '2026-02-01T00:00:00Z', ends_at: '2026-01-01T00:00:00Z' }).success, false)
    assert.equal(dealCreateSchema.safeParse({ ...deal, id: 'x' }).success, false)
    assert.equal(dealUpdateSchema.safeParse({ discount_type: 'percentage', discount_value: 500 }).success, false)
  })
  test('payment / fulfilment / subscription actions are strict', () => {
    assert.equal(paymentActionSchema.safeParse({ action: 'verify', received_amount: 800 }).success, true)
    assert.equal(paymentActionSchema.safeParse({ action: 'verify', status: 'verified' }).success, false)
    assert.equal(paymentActionSchema.safeParse({ action: 'reject' }).success, false, 'reason required')
    assert.equal(paymentActionSchema.safeParse({ action: 'refund', reason: 'legacy single step' }).success, false, 'single-step refund retired')
    assert.equal(paymentActionSchema.safeParse({ action: 'request_refund', reason: 'dup' }).success, false, 'reason too short')
    assert.equal(paymentActionSchema.safeParse({ action: 'request_refund', reason: 'customer cancelled', expected_amount: 800 }).success, true)
    assert.equal(paymentActionSchema.safeParse({ action: 'complete_refund', refund_reference: 'JC-REF-123', confirmed_amount: 800 }).success, true)
    assert.equal(paymentActionSchema.safeParse({ action: 'complete_refund', status: 'refunded' }).success, false)
    assert.equal(paymentActionSchema.safeParse({ action: 'markPaid' }).success, false)
    assert.equal(fulfilmentSchema.safeParse({ status: 'paid' }).success, false)
    assert.equal(fulfilmentSchema.safeParse({ status: 'delivered', payment_status: 'verified' }).success, false)
    assert.equal(subscriptionUpdateSchema.safeParse({ status: 'active' }).success, false, 'reason required')
    assert.equal(subscriptionUpdateSchema.safeParse({ status: 'pending_payment', reason: 'testing it' }).success, false)
  })
})

describe('timezone + admin-configured availability', () => {
  test('Karachi calendar date rolls over at 19:00 UTC, not midnight UTC', () => {
    assert.equal(getPakistanDateString(new Date('2026-03-10T18:59:00Z')), '2026-03-10')
    assert.equal(getPakistanDateString(new Date('2026-03-10T19:00:00Z')), '2026-03-11')
  })
  test('avail:everyday tag makes a dish available any day', () => {
    for (const d of ['Monday', 'Thursday', 'Sunday']) {
      assert.equal(getDishAvailability({ id: 'x', name: 'Soup2', category: 'starter', tags: ['avail:everyday'] }, d).isAvailableToday, true)
    }
  })
  test('avail:<Day> tags restrict a dish to those days', () => {
    const item = { id: 'y', name: 'Special Thing', category: 'main', tags: ['avail:Tuesday', 'avail:Friday', 'slot:winter'] }
    assert.equal(getDishAvailability(item, 'Tuesday').isAvailableToday, true)
    assert.equal(getDishAvailability(item, 'Friday').isAvailableToday, true)
    const mon = getDishAvailability(item, 'Monday')
    assert.equal(mon.isAvailableToday, false)
    assert.equal(mon.cookedOnDay, 'Tuesday')
  })
  test('breakfast stays available daily', () => {
    assert.equal(getDishAvailability({ id: 'b', name: 'Cheese Omelet', category: 'breakfast' }, 'Wednesday').isAvailableToday, true)
  })
})

