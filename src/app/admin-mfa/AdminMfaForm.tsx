'use client'

import { useState } from 'react'
import { toast } from 'sonner'

/**
 * Simple server-verified administrator unlock form (email + password).
 * Validates ADMIN_EMAIL and ADMIN_SECRET_KEY exclusively on the server and sets a signed,
 * expiring HttpOnly session cookie tied to the verified Supabase admin user UUID.
 */
export default function AdminMfaForm({ isReauth = false }: { isReauth?: boolean }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!email.trim() || !password) return
    setBusy(true)
    try {
      const res = await fetch('/api/auth/admin-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(json.error || 'Invalid administrator credentials.')
        return
      }
      toast.success(isReauth ? 'Administrator password confirmed.' : 'Admin dashboard unlocked.')
      window.location.href = '/admin'
    } catch {
      toast.error('Could not verify credentials. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="bg-[#FFFFEF] min-h-screen text-[#C7230F] pt-24 md:pt-32 pb-16 px-4 flex items-center justify-center font-sans">
      <div className="w-full max-w-md bg-white rounded-3xl p-8 border-2 border-[#C7230F]/20 shadow-md">
        <h1 className="text-2xl font-black mb-2">
          {isReauth ? 'Confirm Admin Password' : 'Admin Verification'}
        </h1>
        <p className="text-sm font-bold text-[#C7230F]/70 mb-5">
          {isReauth
            ? 'Please re-enter your administrator email and password to confirm this sensitive financial action.'
            : 'Enter your administrator email and password to unlock the dashboard.'}
        </p>
        <form onSubmit={submit} className="flex flex-col gap-4">
          <input
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            placeholder="Admin email"
            className="w-full p-4 rounded-2xl border-2 border-[#C7230F]/20 bg-[#FFFFEF] text-sm font-bold text-[#C7230F] outline-none focus:border-[#C7230F]"
          />
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            placeholder="Admin password"
            className="w-full p-4 rounded-2xl border-2 border-[#C7230F]/20 bg-[#FFFFEF] text-sm font-bold text-[#C7230F] outline-none focus:border-[#C7230F]"
          />
          <button
            type="submit"
            disabled={busy || !email.trim() || !password}
            className="w-full bg-[#C7230F] hover:bg-[#A31C0C] text-[#FFFFEF] font-black text-sm py-4 rounded-full border-none cursor-pointer shadow-lg transition-all uppercase tracking-wider disabled:opacity-50"
          >
            {busy ? 'Verifying...' : isReauth ? 'Confirm & Continue' : 'Unlock Admin Dashboard'}
          </button>
        </form>
      </div>
    </div>
  )
}
