import type { Metadata } from 'next'
import { redirect, notFound } from 'next/navigation'
import { checkAdmin } from '@/lib/security/admin'
import AdminMfaForm from './AdminMfaForm'

export const metadata: Metadata = { title: 'Admin Verification', robots: { index: false, follow: false } }
export const dynamic = 'force-dynamic'

/**
 * Administrator unlock / recent-password re-verification page.
 * Only an authenticated user who has an active row in `public.admin_users` ever sees this form.
 */
export default async function AdminMfaPage({
  searchParams,
}: {
  searchParams: Promise<{ reauth?: string }>
}) {
  const sp = await searchParams
  const isReauth = sp?.reauth === '1'
  const check = await checkAdmin()

  if (check.status === 'unauthenticated') redirect('/login?next=/admin')
  if (check.status === 'ok' && !isReauth) redirect('/admin')
  if (check.status !== 'reauth_required' && !(check.status === 'ok' && isReauth)) notFound()

  return <AdminMfaForm isReauth={isReauth} />
}
