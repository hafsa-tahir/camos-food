'use client'

import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'

/**
 * TOTP enrolment / verification using Supabase Auth MFA (free, built in).
 * After a successful verification the session is upgraded to AAL2 and the server re-checks it
 * on every /admin request and every /api/admin call.
 */
export default function AdminMfaForm({ needsEnrollment }: { needsEnrollment: boolean }) {
  const [factorId, setFactorId] = useState<string | null>(null)
  const [qr, setQr] = useState<string | null>(null)
  const [secret, setSecret] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const supabase = createClient()
    ;(async () => {
      const { data: factors } = await supabase.auth.mfa.listFactors()
      const verified = factors?.totp?.find((f) => f.status === 'verified')
      if (verified) {
        setFactorId(verified.id)
        return
      }
      if (!needsEnrollment) return
      const { data, error } = await supabase.auth.mfa.enroll({ factorType: 'totp', friendlyName: `camos-admin-${Date.now()}` })
      if (error || !data) {
        toast.error('Could not start authenticator setup.')
        return
      }
      setFactorId(data.id)
      setQr(data.totp.qr_code)
      setSecret(data.totp.secret)
    })()
  }, [needsEnrollment])

  const verify = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!factorId) return
    setBusy(true)
    try {
      const supabase = createClient()
      const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code: code.trim() })
      if (error) {
        toast.error('That code was not accepted. Please try again.')
        return
      }
      window.location.href = '/admin'
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="bg-[#FFFFEF] min-h-screen text-[#C7230F] pt-24 md:pt-32 pb-16 px-4 flex items-center justify-center font-sans">
      <div className="w-full max-w-md bg-white rounded-3xl p-8 border-2 border-[#C7230F]/20 shadow-md">
        <h1 className="text-2xl font-black mb-2">Two-step verification</h1>
        <p className="text-sm font-bold text-[#C7230F]/70 mb-5">
          {qr
            ? 'Scan this QR code with an authenticator app (Google Authenticator, Authy, 1Password…), then enter the 6-digit code.'
            : 'Enter the 6-digit code from your authenticator app.'}
        </p>
        {qr && (
          <div className="flex flex-col items-center gap-2 mb-5">
            <img src={qr} alt="Authenticator QR code" className="w-44 h-44 bg-white" />
            {secret && <code className="text-xs break-all text-center">{secret}</code>}
          </div>
        )}
        <form onSubmit={verify} className="flex flex-col gap-4">
          <input
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
            required
            placeholder="123456"
            className="w-full p-4 rounded-2xl border-2 border-[#C7230F]/20 bg-[#FFFFEF] text-center text-lg font-black tracking-widest text-[#C7230F] outline-none focus:border-[#C7230F]"
          />
          <button
            type="submit"
            disabled={busy || !factorId || code.length !== 6}
            className="w-full bg-[#C7230F] hover:bg-[#A31C0C] text-[#FFFFEF] font-black text-sm py-4 rounded-full border-none cursor-pointer shadow-lg transition-all uppercase tracking-wider disabled:opacity-50"
          >
            {busy ? 'Verifying...' : 'Verify'}
          </button>
        </form>
      </div>
    </div>
  )
}

