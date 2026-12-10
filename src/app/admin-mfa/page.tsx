import type { Metadata } from 'next'
import { redirect, notFound } from 'next/navigation'
import { checkAdmin } from '@/lib/security/admin'
import AdminMfaForm from './AdminMfaForm'

export const metadata: Metadata = { title: 'Verify', robots: { index: false, follow: false } }
export const dynamic = 'force-dynamic'

/** Step-up page: only an authorised administrator who still needs to satisfy MFA ever sees the form. */
export default async function AdminMfaPage() {
  const check = await checkAdmin()
  if (check.status === 'unauthenticated') redirect('/login?next=/admin')
  if (check.status === 'ok') redirect('/admin')
  if (check.status !== 'mfa_required') notFound()
  return <AdminMfaForm needsEnrollment={check.needsEnrollment} />
}

