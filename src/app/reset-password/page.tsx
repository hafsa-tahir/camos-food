'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'

export default function ResetPasswordPage() {
  const router = useRouter()
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [currentPassword, setCurrentPassword] = useState('')
  const [needsCurrent, setNeedsCurrent] = useState(false)
  const [loading, setLoading] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (password !== confirm) {
      toast.error('Passwords do not match.')
      return
    }
    setLoading(true)
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password,
          ...(currentPassword ? { current_password: currentPassword } : {}),
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        if (data.code === 'current_password_required') setNeedsCurrent(true)
        toast.error(data.error || 'Could not update password.')
      } else {
        toast.success('Password updated. You are signed in.')
        router.push('/orders')
        router.refresh()
      }
    } catch {
      toast.error('Could not update password.')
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
          <h1 className="text-3xl font-black text-[#C7230F] mb-2">New Password</h1>
          <p className="text-sm font-bold text-[#C7230F]/70">Use at least 8 characters. A passphrase works well.</p>
        </div>
        <div className="bg-white rounded-3xl p-8 border-2 border-[#C7230F]/20 shadow-md">
          <form onSubmit={handleSubmit} className="flex flex-col gap-5">
            {needsCurrent && (
              <input
                type="password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                required
                autoComplete="current-password"
                placeholder="Current password"
                className="w-full p-4 rounded-2xl border-2 border-[#C7230F]/20 bg-[#FFFFEF] text-sm font-bold text-[#C7230F] outline-none focus:border-[#C7230F]"
              />
            )}
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={8}
              maxLength={128}
              autoComplete="new-password"
              placeholder="New password"
              className="w-full p-4 rounded-2xl border-2 border-[#C7230F]/20 bg-[#FFFFEF] text-sm font-bold text-[#C7230F] outline-none focus:border-[#C7230F]"
            />
            <input
              type="password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              required
              minLength={8}
              maxLength={128}
              autoComplete="new-password"
              placeholder="Confirm new password"
              className="w-full p-4 rounded-2xl border-2 border-[#C7230F]/20 bg-[#FFFFEF] text-sm font-bold text-[#C7230F] outline-none focus:border-[#C7230F]"
            />
            <button
              type="submit"
              disabled={loading}
              className="w-full bg-[#C7230F] hover:bg-[#A31C0C] text-[#FFFFEF] font-black text-sm py-4 rounded-full border-none cursor-pointer shadow-lg transition-all uppercase tracking-wider disabled:opacity-50"
            >
              {loading ? 'Saving...' : 'Update Password'}
            </button>
          </form>
        </div>
      </div>
    </div>
  )
}

