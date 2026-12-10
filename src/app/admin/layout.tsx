import type { Metadata } from 'next'
import { redirect, notFound } from 'next/navigation'
import { checkAdmin } from '@/lib/security/admin'

export const metadata: Metadata = {
  title: 'Admin Dashboard',
  robots: { index: false, follow: false },
}

// Server-side authorization for EVERY /admin route. Nothing below renders for unauthorised visitors,
// so no administrative UI or data is present in their HTML / RSC payload.
export const dynamic = 'force-dynamic'

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const check = await checkAdmin()

  if (check.status === 'unauthenticated') redirect('/login?next=/admin')
  if (check.status === 'reauth_required') redirect('/admin-mfa')
  if (check.status !== 'ok') notFound() // customers, suspended admins, backend errors

  return children
}
