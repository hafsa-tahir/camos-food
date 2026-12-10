'use client'

import { useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('')
  const [loading, setLoading] = useState(false)
  const [sent, setSent] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)
    try {
      const res = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim() }),
      })
      const data = await res.json()
      if (!res.ok) toast.error(data.error || 'Please try again later.')
      else {
        setSent(true)
        toast.success(data.message)
      }
    } catch {
      toast.error('Please try again later.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="bg-[#FFFFEF] min-h-screen text-[#C7230F] pt-24 md:pt-32 pb-16 px-4 flex items-center justify-center font-sans">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <Link href="/" className="inline-block mb-4">
            <img src="/camos-logo-nobg.png" alt="Camo's Foods" className="h-16 w-auto mx-auto object-contain" />
          </Link>
          <h1 className="text-3xl font-black text-[#C7230F] mb-2">Reset Password</h1>
          <p className="text-sm font-bold text-[#C7230F]/70">We will email you a secure link</p>
        </div>
        <div className="bg-white rounded-3xl p-8 border-2 border-[#C7230F]/20 shadow-md">
          {sent ? (
            <p className="text-sm font-bold text-center">
              If an account exists for that email, a reset link is on its way. The link expires shortly.
            </p>
          ) : (
            <form onSubmit={handleSubmit} className="flex flex-col gap-5">
              <div>
                <label className="block text-xs font-black text-[#C7230F] uppercase tracking-wider mb-2">Email</label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  placeholder="you@example.com"
                  className="w-full p-4 rounded-2xl border-2 border-[#C7230F]/20 bg-[#FFFFEF] text-sm font-bold text-[#C7230F] outline-none focus:border-[#C7230F]"
                />
              </div>
              <button
                type="submit"
                disabled={loading}
                className="w-full bg-[#C7230F] hover:bg-[#A31C0C] text-[#FFFFEF] font-black text-sm py-4 rounded-full border-none cursor-pointer shadow-lg transition-all uppercase tracking-wider disabled:opacity-50"
              >
                {loading ? 'Sending...' : 'Send Reset Link'}
              </button>
            </form>
          )}
          <div className="text-center mt-6 text-xs font-bold text-[#C7230F]/70">
            <Link href="/login" className="text-[#C7230F] font-black no-underline hover:underline">
              Back to Sign In
            </Link>
          </div>
        </div>
      </div>
    </div>
  )
}

