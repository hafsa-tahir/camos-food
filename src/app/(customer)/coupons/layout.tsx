import type { Metadata } from 'next'

export const metadata: Metadata = {
  title: 'Referral Rewards & Discount Coupons',
  description:
    'Share your referral code with a friend. They get 10% off and you earn 20% of their original order subtotal in reward credits (valid 90 days) after verified payment.',
  alternates: {
    canonical: '/coupons',
  },
  openGraph: {
    title: 'Referral Rewards & Coupons — Camo\'s Foods',
    description: 'Double rewards referral program: earn discounts on every friend you refer.',
    url: 'https://www.camosfoods.com/coupons',
  },
}

export default function CouponsLayout({ children }: { children: React.ReactNode }) {
  return children
}
