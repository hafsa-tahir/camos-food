'use client'

import { useState, useEffect } from 'react'
import { useCartStore } from '@/store/cartStore'
import { useRouter } from 'next/navigation'
import { ArrowRight, MapPin, Tag, ShieldCheck, ShoppingBag, CreditCard, Banknote, QrCode, Copy, Check, Upload, Sparkles } from 'lucide-react'
import Image from 'next/image'
import Link from 'next/link'
import { formatPrice, errorMessage } from '@/lib/utils'
import AuthModal from '@/components/ui/AuthModal'
import { toast } from 'sonner'

interface CheckoutCustomer {
  id?: string
  name?: string | null
  email?: string | null
  phone?: string | null
  address?: string | null
  account_credit?: number | string | null
}
interface AppliedCoupon {
  code: string
  discount_amount: number
  discount_percent: number
  is_owner_reward?: boolean
}

export default function CheckoutPage() {
  const router = useRouter()
  const items = useCartStore((s) => s.items)
  const clearCart = useCartStore((s) => s.clearCart)
  const total = useCartStore((s) => s.total())
  const totalCal = useCartStore((s) => s.totalCalories())

  const [user, setUser] = useState<CheckoutCustomer | null>(null)
  const [authModalOpen, setAuthModalOpen] = useState(false)
  const [address, setAddress] = useState('')
  const [notes, setNotes] = useState('')
  const [paymentMethod, setPaymentMethod] = useState<'jazzcash' | 'cod'>('jazzcash')
  const [transactionId, setTransactionId] = useState('')
  const [proofFile, setProofFile] = useState<File | null>(null)
  const [proofPreview, setProofPreview] = useState<string | null>(null)
  const [copiedNum, setCopiedNum] = useState(false)

  const [couponCode, setCouponCode] = useState('')
  const [appliedCoupon, setAppliedCoupon] = useState<AppliedCoupon | null>(null)
  const [validatingCoupon, setValidatingCoupon] = useState(false)
  const [useRewardCredit, setUseRewardCredit] = useState(false)
  const [loadingOrder, setLoadingOrder] = useState(false)
  // One key per checkout attempt: double clicks / retries / refreshes can never create a second order.
  const [idempotencyKey] = useState(() => crypto.randomUUID())
  const [pendingOrder, setPendingOrder] = useState<{ id: string; needsProof: boolean } | null>(null)

  const jazzcashNumber = '03040266618'
  const jazzcashName = 'Muhammad Ali'

  useEffect(() => {
    fetch('/api/profile')
      .then((res) => {
        if (!res.ok) throw new Error('Not logged in')
        return res.json()
      })
      .then((data) => {
        if (data.data?.customer) {
          setUser(data.data.customer)
          if (data.data.customer.address) {
            setAddress(data.data.customer.address)
          }
        }
      })
      .catch(() => {
        setUser(null)
        setAuthModalOpen(true)
      })
  }, [])

  // The cart is stored in the browser, so its prices can be stale. Align them with the live catalog
  // (the server prices the order itself at checkout regardless; this only keeps what is shown honest).
  const syncPrices = useCartStore((s) => s.syncPrices)
  useEffect(() => {
    fetch('/api/menu')
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        const catalog = [...(res?.data?.items || []), ...(res?.data?.plans || [])]
        if (catalog.length > 0 && syncPrices(catalog) > 0) {
          toast.info('Some prices in your cart were updated to the current menu prices.')
        }
      })
      .catch(() => {})
  }, [syncPrices])

  const copyAccountNum = () => {
    navigator.clipboard.writeText(jazzcashNumber)
    setCopiedNum(true)
    toast.success(`JazzCash Number ${jazzcashNumber} copied!`)
    setTimeout(() => setCopiedNum(false), 2000)
  }

  const handleProofChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (file) {
      setProofFile(file)
      const reader = new FileReader()
      reader.onloadend = () => {
        setProofPreview(reader.result as string)
      }
      reader.readAsDataURL(file)
      toast.success('Payment screenshot selected!')
    }
  }

  const handleApplyCoupon = async () => {
    if (!couponCode.trim()) return
    setValidatingCoupon(true)
    try {
      const res = await fetch('/api/coupons/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: couponCode,
          // Server prices these lines itself; a client subtotal is never trusted.
          items: items.map((i) => ({ food_item_id: i.food_item.id, quantity: i.quantity })),
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Invalid coupon')

      setAppliedCoupon(data.data)
      toast.success(data.message || 'Coupon applied!')
    } catch (err) {
      toast.error(errorMessage(err) || 'Could not apply coupon')
      setAppliedCoupon(null)
    } finally {
      setValidatingCoupon(false)
    }
  }

  const couponDiscount = appliedCoupon ? appliedCoupon.discount_amount : 0
  const remainingBeforeRewards = Math.max(0, total - couponDiscount)
  const availableRewardCredit = Number(user?.account_credit || 0)
  const rewardCreditToUse = useRewardCredit ? Math.min(availableRewardCredit, remainingBeforeRewards) : 0
  const finalTotal = Math.max(0, remainingBeforeRewards - rewardCreditToUse)

  const handlePlaceOrder = async (e: React.FormEvent) => {
    e.preventDefault()

    if (!user) {
      setAuthModalOpen(true)
      return
    }

    if (!address.trim()) {
      toast.error('Please enter a delivery address')
      return
    }

    if (finalTotal > 0 && paymentMethod === 'jazzcash' && !pendingOrder) {
      if (!/^[A-Za-z0-9_-]{6,40}$/.test(transactionId.trim().replace(/\s+/g, ''))) {
        toast.error('Please enter your JazzCash transaction ID (letters and numbers only)')
        return
      }
      if (!proofFile) {
        toast.error('Please upload your JazzCash transaction screenshot proof')
        return
      }
    }

    setLoadingOrder(true)

    try {
      let orderId = pendingOrder?.id ?? null
      let needsProof = pendingOrder?.needsProof ?? false

      if (!orderId) {
        // Only ids, quantities and choices are sent. Prices / totals are always computed by the server.
        const payload = {
          items: items.map((i) => ({ food_item_id: i.food_item.id, quantity: i.quantity })),
          payment_method: paymentMethod,
          delivery_address: address,
          ...(notes.trim() ? { notes: notes.trim() } : {}),
          idempotency_key: idempotencyKey,
          ...(paymentMethod === 'jazzcash' ? { jazzcash_reference: transactionId.trim() } : {}),
          ...(appliedCoupon ? { coupon_code: appliedCoupon.code } : {}),
          ...(rewardCreditToUse > 0 ? { reward_credit_used: rewardCreditToUse } : {}),
        }

        const res = await fetch('/api/orders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || 'Failed to place order')

        orderId = data.data.order_id as string
        needsProof = Boolean(data.data.requires_proof)
        setPendingOrder({ id: orderId, needsProof })
      }

      // The screenshot is really uploaded (private storage). The cart is only cleared, and success only
      // shown, once the server confirms the proof is stored. On failure the user can simply retry.
      if (needsProof) {
        if (!proofFile) throw new Error('Please attach your payment screenshot to finish this order.')
        const form = new FormData()
        form.append('proof', proofFile)
        const proofRes = await fetch(`/api/orders/${orderId}/payment-proof`, { method: 'POST', body: form })
        const proofData = await proofRes.json().catch(() => ({}))
        if (!proofRes.ok) {
          throw new Error(
            (proofData.error || 'Your screenshot could not be uploaded.') +
              ' Your order is saved — please try uploading the screenshot again.'
          )
        }
      }

      toast.success(
        finalTotal === 0
          ? 'Order placed and paid entirely with your Camo Reward Points!'
          : paymentMethod === 'jazzcash'
          ? 'Order placed! Your payment proof was received and will be verified shortly.'
          : 'Order placed successfully! Cash on delivery.'
      )
      clearCart()
      router.push('/orders?success=true')
    } catch (err) {
      toast.error(errorMessage(err) || 'Error processing checkout')
    } finally {
      setLoadingOrder(false)
    }
  }

  if (items.length === 0) {
    return (
      <div className="bg-[#FFFFEF] min-h-screen flex flex-col items-center justify-center p-6 text-center text-[#C7230F] font-sans">
        <div className="w-20 h-20 bg-[#C7230F]/10 rounded-full flex items-center justify-center text-[#C7230F] mb-6">
          <ShoppingBag size={40} />
        </div>
        <h1 className="text-3xl font-black mb-3">Your Cart is Empty</h1>
        <p className="text-sm font-bold text-[#C7230F]/70 mb-8">Add items to your cart before proceeding to checkout.</p>
        <Link
          href="/menu"
          className="bg-[#C7230F] text-[#FFFFEF] font-black text-sm px-8 py-3.5 rounded-full no-underline shadow-lg uppercase tracking-wider"
        >
          Browse Menu
        </Link>
      </div>
    )
  }

  return (
    <div className="bg-[#FFFFEF] min-h-screen text-[#C7230F] pt-24 md:pt-32 pb-16 px-4 sm:px-6 md:px-12 font-sans">
      <AuthModal
        open={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        onSuccess={() => {
          fetch('/api/profile')
            .then((res) => res.json())
            .then((data) => {
              if (data.data?.customer) setUser(data.data.customer)
            })
        }}
      />

      <div className="max-w-[1280px] mx-auto">
        <h1 className="text-3xl sm:text-4xl lg:text-5xl font-black text-[#C7230F] mb-8">
          Checkout
        </h1>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          {/* Left Column — Details & Payment */}
          <form onSubmit={handlePlaceOrder} className="lg:col-span-7 flex flex-col gap-6">
            
            {/* Delivery Address */}
            <div className="bg-white rounded-3xl p-6 border-2 border-[#C7230F]/20 shadow-xs">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-2xl bg-[#C7230F]/10 text-[#C7230F] flex items-center justify-center">
                  <MapPin size={20} />
                </div>
                <h2 className="font-extrabold text-lg text-[#C7230F]">
                  Delivery Address & Instructions
                </h2>
              </div>

              <textarea
                required
                rows={3}
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="Enter complete delivery address (Street, House/Apt No., Area, City)"
                className="w-full p-4 rounded-2xl border-2 border-[#C7230F]/20 bg-[#FFFFEF] text-sm font-bold text-[#C7230F] outline-none focus:border-[#C7230F] mb-4"
              />

              <div>
                <label className="block text-xs font-black text-[#C7230F] mb-1.5 uppercase tracking-wider">
                  Order Notes (Optional)
                </label>
                <input
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="e.g. Leave at front gate, extra spicy..."
                  className="w-full p-3.5 rounded-xl border-2 border-[#C7230F]/20 bg-[#FFFFEF] text-xs font-bold text-[#C7230F] outline-none focus:border-[#C7230F]"
                />
              </div>
            </div>

            {/* Payment Method */}
            <div className="bg-white rounded-3xl p-6 border-2 border-[#C7230F]/20 shadow-xs">
              <div className="flex items-center gap-3 mb-5">
                <div className="w-10 h-10 rounded-2xl bg-[#C7230F]/10 text-[#C7230F] flex items-center justify-center">
                  <CreditCard size={20} />
                </div>
                <div>
                  <h2 className="font-extrabold text-lg text-[#C7230F]">
                    Select Payment Method
                  </h2>
                  <p className="text-xs font-bold text-[#C7230F]/70">Choose JazzCash Direct Transfer or Cash on Delivery</p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-6">
                <button
                  type="button"
                  onClick={() => setPaymentMethod('jazzcash')}
                  className={`p-4 rounded-2xl border-2 text-left transition-all cursor-pointer flex items-center justify-between ${
                    paymentMethod === 'jazzcash'
                      ? 'border-[#C7230F] bg-[#FFFFEF] shadow-xs'
                      : 'border-[#C7230F]/20 bg-white hover:border-[#C7230F]'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <QrCode size={22} className="text-[#C7230F]" />
                    <div>
                      <div className="font-black text-xs text-[#C7230F]">JazzCash Transfer / QR</div>
                      <div className="text-[11px] font-bold text-[#C7230F]/70">Direct Mobile Transfer</div>
                    </div>
                  </div>
                  {paymentMethod === 'jazzcash' && <Check size={16} className="text-[#C7230F]" />}
                </button>

                <button
                  type="button"
                  onClick={() => setPaymentMethod('cod')}
                  className={`p-4 rounded-2xl border-2 text-left transition-all cursor-pointer flex items-center justify-between ${
                    paymentMethod === 'cod'
                      ? 'border-[#C7230F] bg-[#FFFFEF] shadow-xs'
                      : 'border-[#C7230F]/20 bg-white hover:border-[#C7230F]'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <Banknote size={22} className="text-[#C7230F]" />
                    <div>
                      <div className="font-black text-xs text-[#C7230F]">Cash & Carry / COD</div>
                      <div className="text-[11px] font-bold text-[#C7230F]/70">Pay Cash Upon Delivery</div>
                    </div>
                  </div>
                  {paymentMethod === 'cod' && <Check size={16} className="text-[#C7230F]" />}
                </button>
              </div>

              {/* JAZZCASH BOX */}
              {paymentMethod === 'jazzcash' && (
                <div className="bg-[#C7230F] rounded-2xl p-6 text-[#FFFFEF] mb-4 shadow-xl border-2 border-white/20">
                  <div className="flex items-center justify-between gap-3 pb-4 border-b border-white/20 mb-4">
                    <div className="flex items-center gap-2">
                      <ShieldCheck size={18} className="text-[#FFFFEF]" />
                      <span className="font-black text-xs tracking-wider uppercase">JazzCash Official Account</span>
                    </div>
                    <span className="text-[10px] bg-white/20 px-2.5 py-0.5 rounded-full font-black">VERIFIED</span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 items-center mb-6">
                    <div className="space-y-3">
                      <div>
                        <div className="text-[11px] text-[#FFFFEF]/80 font-black uppercase tracking-wider">Account Title Name</div>
                        <div className="font-black text-xl text-white">{jazzcashName}</div>
                      </div>

                      <div>
                        <div className="text-[11px] text-[#FFFFEF]/80 font-black uppercase tracking-wider">JazzCash Account Number</div>
                        <div className="flex items-center gap-2 mt-1">
                          <span className="font-black text-2xl text-white tracking-widest bg-black/30 px-3 py-1 rounded-xl border border-white/20">
                            {jazzcashNumber}
                          </span>
                          <button
                            type="button"
                            onClick={copyAccountNum}
                            className="p-2 rounded-xl bg-[#FFFFEF] text-[#C7230F] cursor-pointer border-none font-black"
                          >
                            {copiedNum ? <Check size={16} /> : <Copy size={16} />}
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="bg-white rounded-2xl p-4 text-center text-[#C7230F] shadow-md">
                      <div className="text-[10px] font-black text-[#C7230F] uppercase tracking-wider mb-2">
                        SCAN TO PAY VIA JAZZCASH APP
                      </div>
                      <div className="w-36 h-36 mx-auto bg-white p-2 rounded-xl border border-gray-200 flex items-center justify-center">
                        <img
                          src={`https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=03040266618`}
                          alt="JazzCash Scannable QR Code"
                          className="w-full h-full object-contain"
                        />
                      </div>
                      <div className="text-[10px] font-bold text-[#C7230F]/70 mt-1.5">
                        JazzCash: {jazzcashNumber}
                      </div>
                    </div>
                  </div>

                  <div className="space-y-4 pt-4 border-t border-white/20">
                    <div>
                      <label className="block text-xs font-black text-white mb-1.5 uppercase tracking-wider">
                        JazzCash Transaction ID (TID) *
                      </label>
                      <input
                        type="text"
                        required={paymentMethod === 'jazzcash'}
                        value={transactionId}
                        onChange={(e) => setTransactionId(e.target.value)}
                        placeholder="Enter your JazzCash transaction ID"
                        className="w-full p-3.5 rounded-xl bg-white text-[#C7230F] font-black text-sm outline-none placeholder:text-gray-400"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-black text-white mb-1.5 uppercase tracking-wider">
                        Upload Payment Screenshot Proof *
                      </label>
                      <div className="relative border-2 border-dashed border-white/40 hover:border-white rounded-xl p-4 bg-black/20 text-center transition-colors">
                        <input
                          type="file"
                          accept="image/*"
                          required={paymentMethod === 'jazzcash'}
                          onChange={handleProofChange}
                          className="absolute inset-0 opacity-0 cursor-pointer w-full h-full"
                        />
                        <div className="flex items-center justify-center gap-2 text-xs text-white font-black">
                          <Upload size={16} />
                          <span>{proofFile ? proofFile.name : 'Click to Upload Transaction Screenshot'}</span>
                        </div>
                      </div>

                      {proofPreview && (
                        <div className="mt-3 relative w-full h-32 rounded-xl overflow-hidden border border-white/30">
                          <img src={proofPreview} alt="Payment Proof Preview" className="w-full h-full object-cover" />
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {paymentMethod === 'cod' && (
                <div className="bg-[#FFFFEF] rounded-2xl p-4 border border-[#C7230F]/20 text-xs font-bold text-[#C7230F]">
                  <div className="font-black mb-1">Cash on Delivery / Cash & Carry</div>
                  <div>Pay cash to our delivery driver upon order arrival or at restaurant pickup counter.</div>
                </div>
              )}
            </div>

            {/* Camo's Reward Points Card (Spend Rewards) */}
            {availableRewardCredit > 0 && (
              <div className="bg-white rounded-3xl p-6 border-2 border-[#C7230F] shadow-sm">
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-2xl bg-[#C7230F] text-[#FFFFEF] flex items-center justify-center">
                      <Sparkles size={20} />
                    </div>
                    <div>
                      <h2 className="font-extrabold text-base text-[#C7230F]">
                        Camo&apos;s Reward Points Available
                      </h2>
                      <p className="text-xs font-bold text-[#C7230F]/70">
                        Balance: <strong className="text-[#C7230F] font-black">PKR {availableRewardCredit}</strong>
                      </p>
                    </div>
                  </div>
                </div>

                <p className="text-xs font-bold text-[#C7230F]/80 mb-4 leading-relaxed">
                  You earned PKR {availableRewardCredit} in reward points from friend referrals! Apply your rewards directly as a cash discount on this order.
                </p>

                <button
                  type="button"
                  onClick={() => {
                    const next = !useRewardCredit
                    setUseRewardCredit(next)
                    if (next) {
                      toast.success(`Applied PKR ${Math.min(availableRewardCredit, remainingBeforeRewards)} from Rewards!`)
                    } else {
                      toast.info('Removed Rewards credit from order.')
                    }
                  }}
                  style={{
                    backgroundColor: useRewardCredit ? '#C7230F' : '#FFFFEF',
                    color: useRewardCredit ? '#FFFFEF' : '#C7230F',
                    borderColor: '#C7230F'
                  }}
                  className="w-full py-3.5 px-4 rounded-2xl font-black text-xs uppercase tracking-wider border-2 transition-all flex items-center justify-center gap-2 cursor-pointer shadow-xs hover:opacity-95"
                >
                  <Check size={16} className={useRewardCredit ? 'inline' : 'hidden'} />
                  <span>
                    {useRewardCredit
                      ? `Applied PKR ${Math.min(availableRewardCredit, remainingBeforeRewards)} from Rewards!`
                      : `Apply PKR ${Math.min(availableRewardCredit, remainingBeforeRewards)} from Rewards`}
                  </span>
                </button>
              </div>
            )}

            {/* Promo Code Card */}
            <div className="bg-white rounded-3xl p-6 border-2 border-[#C7230F]/20 shadow-xs">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-2xl bg-[#C7230F]/10 text-[#C7230F] flex items-center justify-center">
                  <Tag size={20} />
                </div>
                <div>
                  <h2 className="font-extrabold text-lg text-[#C7230F]">
                    Promo or Referral Code
                  </h2>
                  <p className="text-xs font-bold text-[#C7230F]/70">Enter code for 10% friend discount or your 20% creator reward</p>
                </div>
              </div>

              <div className="flex gap-2">
                <input
                  type="text"
                  value={couponCode}
                  onChange={(e) => setCouponCode(e.target.value.toUpperCase())}
                  placeholder="e.g. CAMO4ZXKM"
                  className="flex-1 p-3.5 rounded-xl border-2 border-[#C7230F]/20 bg-[#FFFFEF] text-xs font-mono font-black text-[#C7230F] outline-none"
                />
                <button
                  type="button"
                  onClick={handleApplyCoupon}
                  disabled={validatingCoupon || !couponCode.trim()}
                  className="bg-[#C7230F] text-[#FFFFEF] font-black text-xs px-6 py-3.5 rounded-xl border-none cursor-pointer hover:bg-[#A31C0C] transition-colors disabled:opacity-50"
                >
                  {validatingCoupon ? 'Validating...' : 'Apply'}
                </button>
              </div>

              {appliedCoupon && (
                <div className="mt-3 bg-[#FFFFEF] p-4 rounded-xl border border-[#C7230F]/30 space-y-1.5">
                  <div className="flex justify-between items-center text-xs">
                    <span className="font-extrabold text-[#C7230F]">
                      Code &apos;{appliedCoupon.code}&apos; Applied! ({appliedCoupon.discount_percent}% OFF{appliedCoupon.is_owner_reward ? ' • 20% Owner Reward' : ''})
                    </span>
                    <span className="font-black text-[#C7230F]">
                      - PKR {appliedCoupon.discount_amount}
                    </span>
                  </div>
                  <p className="text-[11px] text-[#C7230F]/80 font-bold leading-normal">
                    {appliedCoupon.is_owner_reward
                      ? '✓ Your reward discount is applied to your payable total (final amount is confirmed by the server at checkout).'
                      : 'Single-use referral key: it is reserved for this order. Your referrer receives their reward once your payment is verified.'}
                  </p>
                </div>
              )}
            </div>

            {/* Submit Button */}
            <button
              type="submit"
              disabled={loadingOrder}
              style={{ color: '#C7230F', backgroundColor: '#FFFFEF' }}
              className="w-full bg-[#FFFFEF] text-[#C7230F] font-black text-base py-4 rounded-full border-2 border-[#C7230F] shadow-xl hover:scale-[1.01] transition-all cursor-pointer flex items-center justify-center gap-2.5 uppercase tracking-wider"
            >
              {loadingOrder ? (
                'Processing Order...'
              ) : (
                <>
                  <CreditCard size={20} style={{ color: '#C7230F' }} />
                  <span style={{ color: '#C7230F', fontWeight: 900 }}>
                    Place Order ({formatPrice(finalTotal)})
                  </span>
                </>
              )}
            </button>
          </form>

          {/* Right Column — Summary */}
          <div className="lg:col-span-5 bg-white rounded-3xl p-6 border-2 border-[#C7230F]/20 shadow-md sticky top-28">
            <h2 className="font-black text-xl text-[#C7230F] mb-4 pb-3 border-b border-[#C7230F]/15">
              Order Summary
            </h2>

            <div className="space-y-3 mb-4 pb-4 border-b border-[#C7230F]/15">
              {items.map(({ food_item: item, quantity: qty }) => (
                <div key={item.id} className="flex justify-between items-center text-xs">
                  <div>
                    <div className="font-black text-[#C7230F]">{item.name}</div>
                    <div className="text-[11px] font-bold text-[#C7230F]/70">Qty: {qty} × {formatPrice(item.price)}</div>
                  </div>
                  <div className="font-black text-[#C7230F]">
                    {formatPrice(item.price * qty)}
                  </div>
                </div>
              ))}
            </div>

            <div className="space-y-2 text-xs mb-4">
              <div className="flex justify-between text-[#C7230F]/70 font-bold">
                <span>Subtotal</span>
                <span className="font-black text-[#C7230F]">{formatPrice(total)}</span>
              </div>

              {appliedCoupon && (
                <div className="flex justify-between text-[#C7230F] font-extrabold">
                  <span>
                    Discount ({appliedCoupon.code} • {appliedCoupon.discount_percent}%{appliedCoupon.is_owner_reward ? ' Reward' : ''})
                  </span>
                  <span className="font-black">- {formatPrice(appliedCoupon.discount_amount)}</span>
                </div>
              )}

              {rewardCreditToUse > 0 && (
                <div className="flex justify-between text-[#C7230F] font-extrabold">
                  <span>Reward Points Applied</span>
                  <span className="font-black">- {formatPrice(rewardCreditToUse)}</span>
                </div>
              )}

              <div className="flex justify-between text-[#C7230F]/70 font-bold">
                <span>Total Energy</span>
                <span className="font-black text-[#C7230F]">{totalCal} kcal</span>
              </div>
            </div>

            <div className="flex justify-between items-center pt-4 border-t border-[#C7230F]/15">
              <span className="font-extrabold text-base text-[#C7230F]">Payable Total</span>
              <span className="font-black text-2xl text-[#C7230F]">{formatPrice(finalTotal)}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
