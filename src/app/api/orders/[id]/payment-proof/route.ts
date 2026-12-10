import { NextRequest } from 'next/server'
import { randomUUID, createHash } from 'node:crypto'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, mapDbError, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES } from '@/lib/security/rateLimit'
import { MAX_PROOF_BYTES, PAYMENT_PROOF_BUCKET, buildProofPath, detectImageType } from '@/lib/payments/proof'

const MAX_PROOFS_PER_ORDER = 3

/**
 * Customer uploads the JazzCash screenshot for THEIR OWN order into a PRIVATE bucket.
 * The success response is returned only after the file is stored, verified to exist, recorded in
 * the database and the order has moved to "proof_submitted". Anything less is an error.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let uploadedPath: string | null = null
  try {
    const { id: orderId } = await params
    if (!/^[0-9a-f-]{36}$/i.test(orderId)) return apiError('Order not found.', 404)

    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('Please sign in.', 401)
    const userId = userData.user.id

    const limited = await enforceRateLimit(RATE_RULES.proofUpload, userId)
    if (!limited.ok) return limited.response!

    const declared = Number(request.headers.get('content-length') || '0')
    if (declared > MAX_PROOF_BYTES + 64 * 1024) return apiError('The image is too large (max 5 MB).', 413)

    let form: FormData
    try {
      form = await request.formData()
    } catch {
      return apiError('Invalid upload.', 400)
    }
    const file = form.get('proof')
    if (!(file instanceof File)) return apiError('Please attach your payment screenshot.', 400)
    if (file.size === 0) return apiError('The image is empty.', 400)
    if (file.size > MAX_PROOF_BYTES) return apiError('The image is too large (max 5 MB).', 413)

    const bytes = new Uint8Array(await file.arrayBuffer())
    const type = detectImageType(bytes)
    if (!type) return apiError('Only JPG, PNG or WebP images are accepted.', 415)

    const service = await createServiceClient()
    // Ownership is checked explicitly because the service client bypasses RLS.
    const { data: order, error: orderError } = await service
      .from('orders')
      .select('id, customer_id, payment_method, payment_status')
      .eq('id', orderId)
      .eq('customer_id', userId)
      .maybeSingle()
    if (orderError) return mapDbError(orderError)
    if (!order) return apiError('Order not found.', 404)
    if (order.payment_method !== 'jazzcash') return apiError('This order does not use JazzCash.', 409)
    if (!['pending', 'proof_submitted'].includes(order.payment_status)) return apiError('Payment proof can no longer be submitted for this order.', 409)

    const { count } = await service.from('payment_proofs').select('id', { count: 'exact', head: true }).eq('order_id', orderId)
    if ((count || 0) >= MAX_PROOFS_PER_ORDER) return apiError('Too many proof images were already uploaded for this order.', 409)

    const path = buildProofPath(userId, orderId, randomUUID(), type.ext)
    const { error: uploadError } = await service.storage.from(PAYMENT_PROOF_BUCKET).upload(path, bytes, {
      contentType: type.mime,
      upsert: false,
      cacheControl: '0',
    })
    if (uploadError) {
      console.error('[proof] upload failed:', uploadError.message.slice(0, 120))
      return apiError('We could not store your screenshot. Please try again.', 502)
    }
    uploadedPath = path

    // Verify the object really exists before claiming success.
    const dir = path.slice(0, path.lastIndexOf('/'))
    const name = path.slice(path.lastIndexOf('/') + 1)
    const { data: listed, error: listError } = await service.storage.from(PAYMENT_PROOF_BUCKET).list(dir, { search: name })
    if (listError || !listed?.some((o) => o.name === name)) {
      await service.storage.from(PAYMENT_PROOF_BUCKET).remove([path])
      return apiError('We could not confirm your screenshot was stored. Please try again.', 502)
    }

    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const { error: insertError } = await service.from('payment_proofs').insert({
      order_id: orderId, customer_id: userId, storage_path: path, mime_type: type.mime, size_bytes: bytes.length, sha256,
    })
    if (insertError) {
      await service.storage.from(PAYMENT_PROOF_BUCKET).remove([path])
      return mapDbError(insertError)
    }

    const { error: stateError } = await service.rpc('mark_proof_submitted', { p_order: orderId, p_customer: userId })
    if (stateError) return mapDbError(stateError)

    return jsonNoStore({ message: 'Payment proof received. We will verify your payment shortly.', data: { order_id: orderId, payment_status: 'proof_submitted' } })
  } catch (err) {
    if (uploadedPath) {
      try {
        const service = await createServiceClient()
        await service.storage.from(PAYMENT_PROOF_BUCKET).remove([uploadedPath])
      } catch {
        // best effort cleanup; orphan cleanup procedure is documented
      }
    }
    return handleUnexpected(err, 'orders:proof')
  }
}
