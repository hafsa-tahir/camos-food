import { NextRequest } from 'next/server'
import { randomUUID, createHash } from 'node:crypto'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, mapDbError, handleUnexpected } from '@/lib/security/errors'
import { enforceRateLimit, RATE_RULES } from '@/lib/security/rateLimit'
import { MAX_PROOF_BYTES, PAYMENT_PROOF_BUCKET, buildProofPath, detectImageType } from '@/lib/payments/proof'

const MAX_PROOFS_PER_ORDER = 3

/**
 * Customer uploads the JazzCash screenshot for THEIR OWN order into a PRIVATE bucket.
 * Flow:
 *  1. Auth, rate-limit, file size & magic-byte validation, fast pre-flight order/count check.
 *  2. Upload to private bucket + confirm object exists.
 *  3. Atomic DB transaction register_payment_proof(): locks the order row FOR UPDATE, re-enforces
 *     max proof count under concurrency, inserts payment_proofs, and transitions payment_status to
 *     "proof_submitted". If this fails, the uploaded Storage object is removed (compensating cleanup).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let uploadedPath: string | null = null
  const cleanupStorage = async (service: Awaited<ReturnType<typeof createServiceClient>>, path: string) => {
    try {
      const { error } = await service.storage.from(PAYMENT_PROOF_BUCKET).remove([path])
      if (error) console.error('[proof] compensating storage cleanup failed:', path, error.message.slice(0, 120))
    } catch (e) {
      console.error('[proof] compensating storage cleanup threw:', path, e instanceof Error ? e.message : 'unknown')
    }
  }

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
    // Fast pre-flight check (authoritative lock + re-check happens inside register_payment_proof).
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

    const { count, error: countError } = await service
      .from('payment_proofs')
      .select('id', { count: 'exact', head: true })
      .eq('order_id', orderId)
    if (countError) return mapDbError(countError)
    if ((count ?? 0) >= MAX_PROOFS_PER_ORDER) return apiError('Too many proof images were already uploaded for this order.', 409)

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

    // Verify the object really exists before recording it in the database.
    const dir = path.slice(0, path.lastIndexOf('/'))
    const name = path.slice(path.lastIndexOf('/') + 1)
    const { data: listed, error: listError } = await service.storage.from(PAYMENT_PROOF_BUCKET).list(dir, { search: name })
    if (listError || !listed?.some((o) => o.name === name)) {
      await cleanupStorage(service, path)
      uploadedPath = null
      return apiError('We could not confirm your screenshot was stored. Please try again.', 502)
    }

    // Atomic transactional registration: locks the order row, enforces max_proofs under concurrency,
    // inserts payment_proofs, and transitions order/transaction/subscription states together.
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const { error: rpcError } = await service.rpc('register_payment_proof', {
      p_order: orderId,
      p_customer: userId,
      p_storage_path: path,
      p_mime_type: type.mime,
      p_size_bytes: bytes.length,
      p_sha256: sha256,
      p_max_proofs: MAX_PROOFS_PER_ORDER,
    })
    if (rpcError) {
      await cleanupStorage(service, path)
      uploadedPath = null
      return mapDbError(rpcError)
    }

    uploadedPath = null // committed in DB
    return jsonNoStore({ message: 'Payment proof received. We will verify your payment shortly.', data: { order_id: orderId, payment_status: 'proof_submitted' } })
  } catch (err) {
    if (uploadedPath) {
      try {
        const service = await createServiceClient()
        await cleanupStorage(service, uploadedPath)
      } catch {
        // best effort cleanup; orphan cleanup procedure is documented
      }
    }
    return handleUnexpected(err, 'orders:proof')
  }
}
