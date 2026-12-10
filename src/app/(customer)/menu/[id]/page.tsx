'use client'

import { useEffect, useMemo, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import Image from 'next/image'
import Link from 'next/link'
import {
  ArrowLeft,
  ArrowRight,
  Calendar,
  Heart,
  ShoppingBag,
  Plus,
  Minus,
  Flame,
  Beef,
  Wheat,
  Droplets,
  Clock,
  Truck,
  ShieldCheck,
  UtensilsCrossed,
  CheckCircle2,
  AlertCircle,
  Sparkles,
  Scale,
  ChefHat,
  Apple
} from 'lucide-react'
import { FoodItem } from '@/lib/types'
import { formatPrice } from '@/lib/utils'
import { useCartStore } from '@/store/cartStore'
import { useFavoritesStore } from '@/store/favoritesStore'
import { toast } from 'sonner'
import { REAL_MENU_ITEMS, WINTER_PLAN_DISHES, enrichFoodItem } from '@/lib/menuData'
import { getDishAvailability } from '@/lib/schedule'

export default function ProductPage() {
  const params = useParams()
  const router = useRouter()
  const id = params.id as string

  const addItem = useCartStore((s) => s.addItem)
  const updateQty = useCartStore((s) => s.updateQuantity)
  const cartItems = useCartStore((s) => s.items)

  // The in-code baseline is only a first paint; the database record (authoritative price and
  // availability) replaces it as soon as it arrives.
  const localItem = useMemo(() => {
    const allLocal = [...REAL_MENU_ITEMS, ...WINTER_PLAN_DISHES]
    const local = allLocal.find((i) => i.id === id || i.name.toLowerCase() === id.toLowerCase())
    return local ? enrichFoodItem(local) : null
  }, [id])
  const [remote, setRemote] = useState<{ id: string; item: FoodItem | null } | null>(null)
  const [variantChoice, setVariantChoice] = useState<string | null>(null)

  const item: FoodItem | null = (remote && remote.id === id ? remote.item : null) ?? localItem
  const loading = !item && !(remote && remote.id === id)
  const selectedVariant = variantChoice ?? item?.variants?.[0]?.name ?? null

  const toggleFav = useFavoritesStore((s) => s.toggleFavorite)
  const isFav = useFavoritesStore((s) => s.isFavorite(id))

  const cartItem = cartItems.find((i) => i.food_item.id === item?.id || i.food_item.id === id)
  const qty = cartItem?.quantity || 0

  useEffect(() => {
    let cancelled = false
    fetch(`/api/menu/${encodeURIComponent(id)}`)
      .then((r) => r.json())
      .then(({ data }) => {
        if (!cancelled) setRemote({ id, item: data ? enrichFoodItem(data) : null })
      })
      .catch(() => {
        if (!cancelled) setRemote({ id, item: null })
      })
    return () => {
      cancelled = true
    }
  }, [id])
  if (loading) {
    return (
      <div className="bg-[#FFFFEF] min-h-screen flex items-center justify-center font-sans">
        <div className="w-10 h-10 border-4 border-[#C7230F]/20 border-t-[#C7230F] rounded-full animate-spin" />
      </div>
    )
  }

  if (!item) {
    return (
      <div className="bg-[#FFFFEF] min-h-screen flex flex-col items-center justify-center gap-4 p-6 font-sans text-center text-[#C7230F]">
        <div className="w-16 h-16 bg-[#C7230F]/10 rounded-full flex items-center justify-center text-[#C7230F]">
          <UtensilsCrossed size={32} />
        </div>
        <h1 className="text-2xl font-black">Dish Not Found</h1>
        <Link
          href="/menu"
          className="bg-[#C7230F] text-[#FFFFEF] px-7 py-3 rounded-full font-black text-sm no-underline shadow-md hover:bg-[#A31C0C] transition-colors"
        >
          Back to Menu
        </Link>
      </div>
    )
  }

  // Calculate detailed macro stats
  const originalPrice = Math.round(item.price * 1.25)
  const discountPercent = 20
  const totalMacros = item.protein_g + item.carbs_g + item.fat_g
  const proteinPct = totalMacros > 0 ? Math.round((item.protein_g / totalMacros) * 100) : 30
  const carbsPct = totalMacros > 0 ? Math.round((item.carbs_g / totalMacros) * 100) : 50
  const fatPct = totalMacros > 0 ? Math.round((item.fat_g / totalMacros) * 100) : 20

  const availability = item ? getDishAvailability(item) : { isAvailableToday: true, isBreakfast: false, isSpecialToday: false, statusLabel: '', badgeLabel: '' }
  const isAvailable = availability.isAvailableToday && item.status !== 'inactive'

  const add = () => {
    if (!isAvailable) {
      toast.info(
        availability.cookedOnDay
          ? `"${item.name}" is cooked fresh on ${availability.cookedOnDay}s! Available every ${availability.cookedOnDay}.`
          : `"${item.name}" is not available today.`
      )
      return
    }
    addItem(item)
    toast.success(`Added ${item.name} to cart${selectedVariant ? ` (${selectedVariant})` : ''}`)
  }

  const related = REAL_MENU_ITEMS.filter(
    (i) => i.category === item.category && i.id !== item.id
  ).slice(0, 3)

  return (
    <div className="bg-[#FFFFEF] min-h-screen text-[#C7230F] pt-24 md:pt-28 pb-16 font-sans">
      <div className="max-w-[1280px] mx-auto px-4 sm:px-6 md:px-12">
        {/* Back Button */}
        <div className="mb-6">
          <button
            onClick={() => router.back()}
            className="inline-flex items-center gap-2 bg-white border-2 border-[#C7230F]/20 rounded-full px-5 py-2.5 cursor-pointer font-black text-xs sm:text-sm text-[#C7230F] hover:border-[#C7230F] transition-all shadow-xs"
          >
            <ArrowLeft size={16} /> Back to Menu
          </button>
        </div>

        {/* Hero Section */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 md:gap-12 items-start mb-12">
          {/* Left: Product Image */}
          <div className="relative rounded-3xl overflow-hidden bg-white border-2 border-[#C7230F]/20 aspect-square max-h-[500px] shadow-lg">
            {item.image_url ? (
              <Image
                src={item.image_url}
                alt={item.name}
                fill
                className="object-cover"
                unoptimized
                priority
              />
            ) : (
              <div className="flex items-center justify-center h-full text-[#C7230F] font-black text-2xl">
                Camo&apos;s Foods
              </div>
            )}

            {/* Badges */}
            <div className="absolute top-4 left-4 flex gap-2 z-10">
              <span className="bg-[#C7230F] text-[#FFFFEF] text-xs font-black px-3.5 py-1.5 rounded-xl shadow-sm">
                -{discountPercent}% OFF
              </span>
              <span className="bg-[#FFFFEF] text-[#C7230F] text-xs font-black px-3.5 py-1.5 rounded-xl border border-[#C7230F]/20 capitalize shadow-sm">
                {item.category}
              </span>
            </div>

            {/* Wishlist */}
            <button
              onClick={() => {
                if (item) {
                  const added = toggleFav(item)
                  if (added) toast.success(`Saved ${item.name} to Favorites`)
                  else toast.info(`Removed ${item.name} from Favorites`)
                }
              }}
              aria-label="Favorites"
              className="absolute top-4 right-4 z-10 w-11 h-11 bg-[#FFFFEF] rounded-2xl border border-[#C7230F]/20 flex items-center justify-center cursor-pointer shadow-md hover:scale-105 transition-transform"
            >
              <Heart
                size={20}
                className={isFav ? 'fill-[#C7230F] stroke-[#C7230F]' : 'stroke-[#C7230F] fill-none'}
              />
            </button>
          </div>

          {/* Right: Product Info */}
          <div className="flex flex-col gap-5">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-black text-[#C7230F] tracking-widest uppercase flex items-center gap-1.5">
                <Sparkles size={14} /> CAMO&apos;S KITCHEN · {item.category}
              </span>
              {item.tags && item.tags.filter((t) => !t.includes(':')).length > 0 && (
                <span className="text-[11px] font-extrabold text-[#C7230F] bg-white border border-[#C7230F]/20 px-3 py-1 rounded-md uppercase tracking-wider">
                  ✦ {item.tags.filter((t) => !t.includes(':'))[0]}
                </span>
              )}
            </div>

            <h1 className="text-3xl sm:text-4xl lg:text-5xl font-black text-[#C7230F] leading-tight">
              {item.name}
            </h1>

            {item.description && (
              <p className="text-sm sm:text-base text-[#C7230F]/85 leading-relaxed font-medium">
                {item.description}
              </p>
            )}

            {/* Price */}
            <div className="flex items-baseline gap-3">
              <span className="text-3xl sm:text-4xl font-black text-[#C7230F]">
                {formatPrice(item.price)}
              </span>
              <span className="text-base font-bold text-[#C7230F]/40 line-through">
                {formatPrice(originalPrice)}
              </span>
              <span className="bg-[#C7230F]/10 text-[#C7230F] text-xs font-black px-3 py-1 rounded-full border border-[#C7230F]/20">
                Save {formatPrice(originalPrice - item.price)}
              </span>
            </div>

            {/* Variants */}
            {item.variants && item.variants.length > 0 && (
              <div>
                <div className="text-xs font-black text-[#C7230F] uppercase tracking-wider mb-2">
                  Select Flavor / Option
                </div>
                <div className="flex gap-2 flex-wrap">
                  {item.variants.map((v) => (
                    <button
                      key={v.name}
                      onClick={() => setVariantChoice(v.name)}
                      className={`px-4 py-2.5 rounded-full text-xs font-black border-2 transition-all cursor-pointer ${
                        selectedVariant === v.name
                          ? 'bg-[#C7230F] text-[#FFFFEF] border-[#C7230F] shadow-md'
                          : 'bg-white text-[#C7230F] border-[#C7230F]/20 hover:border-[#C7230F]'
                      }`}
                    >
                      {v.name}
                      {v.price ? ` (+${formatPrice(v.price)})` : ''}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Add to Cart or Unavailable Notice */}
            {!isAvailable ? (
              <div className="flex flex-col gap-3.5 mt-2">
                <div className="bg-neutral-100 border-2 border-neutral-300 rounded-2xl p-4 text-left">
                  <div className="flex items-center gap-2 font-black text-sm text-[#C7230F] mb-1">
                    <Clock size={16} className="text-[#C7230F]" />
                    <span>Not Available for Today&apos;s Order</span>
                  </div>
                  <p className="text-xs text-neutral-600 font-medium leading-relaxed">
                    {availability.cookedOnDay
                      ? `As a home kitchen, this dish is cooked fresh every ${availability.cookedOnDay}. You can order it on ${availability.cookedOnDay}, or subscribe to a weekly meal plan on our Deals page.`
                      : "This dish is currently not on today's kitchen schedule."}
                  </p>
                </div>

                <div className="flex items-center gap-3 flex-wrap">
                  <button
                    type="button"
                    disabled
                    className="inline-flex items-center gap-2 bg-neutral-300 text-neutral-600 px-7 py-3.5 rounded-full font-black text-xs cursor-not-allowed border-none uppercase tracking-wider"
                  >
                    <Calendar size={15} />
                    {availability.cookedOnDay ? `Available on ${availability.cookedOnDay}` : 'Not Available Today'}
                  </button>

                  <Link
                    href="/menu"
                    className="inline-flex items-center gap-2 bg-[#C7230F] hover:bg-[#A31C0C] text-[#FFFFEF] px-6 py-3.5 rounded-full font-black text-xs no-underline uppercase tracking-wider shadow-md transition-all"
                  >
                    <span>View Today&apos;s Dishes</span>
                    <ArrowRight size={14} />
                  </Link>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-4 mt-2">
                {qty === 0 ? (
                  <button
                    onClick={add}
                    className="inline-flex items-center gap-3 bg-[#C7230F] hover:bg-[#A31C0C] text-[#FFFFEF] px-8 py-4 rounded-full font-black text-sm shadow-lg hover:shadow-xl transition-all cursor-pointer border-none uppercase tracking-wider"
                  >
                    <ShoppingBag size={18} /> Add to Cart
                  </button>
                ) : (
                  <div className="h-12 bg-[#C7230F] rounded-full px-3 flex items-center gap-3 shadow-md">
                    <button
                      onClick={() => updateQty(item.id, qty - 1)}
                      className="w-7 h-7 bg-white/20 hover:bg-white/30 rounded-full text-[#FFFFEF] flex items-center justify-center border-none cursor-pointer"
                    >
                      <Minus size={14} strokeWidth={2.5} />
                    </button>
                    <span className="text-[#FFFFEF] text-sm font-black min-w-[20px] text-center">
                      {qty}
                    </span>
                    <button
                      onClick={add}
                      className="w-7 h-7 bg-[#FFFFEF] rounded-full text-[#C7230F] flex items-center justify-center border-none cursor-pointer font-black"
                    >
                      <Plus size={14} strokeWidth={2.5} />
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Features Row */}
            <div className="grid grid-cols-3 gap-3 mt-4">
              {[
                { icon: ShieldCheck, label: '100% Halal', sub: 'Certified' },
                { icon: Clock, label: 'Fresh Daily', sub: 'Cooked to Order' },
                { icon: Truck, label: 'Fast Delivery', sub: 'Under 45 Mins' },
              ].map((f) => (
                <div
                  key={f.label}
                  className="bg-white border-2 border-[#C7230F]/15 rounded-2xl p-3 text-center"
                >
                  <f.icon size={20} className="text-[#C7230F] mx-auto mb-1" />
                  <div className="text-xs font-black text-[#C7230F]">{f.label}</div>
                  <div className="text-[10px] font-bold text-[#C7230F]/60">{f.sub}</div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Nutrition & Macro Breakdown Section */}
        <div className="bg-white rounded-3xl border-2 border-[#C7230F]/20 p-6 sm:p-10 mb-10 shadow-xs">
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6">
            <div>
              <div className="text-xs font-black text-[#C7230F] uppercase tracking-wider mb-1 flex items-center gap-1.5">
                <Apple size={16} /> DIETITIAN APPROVED NUTRITION
              </div>
              <h2 className="text-2xl sm:text-3xl font-black text-[#C7230F]">
                Nutrition & Macros
              </h2>
            </div>

            <div className="bg-[#FFFFEF] border-2 border-[#C7230F]/20 px-4 py-2 rounded-2xl flex items-center gap-2 text-xs font-black text-[#C7230F]">
              <Scale size={16} />
              <span>Portion: {item.serving_size || '1 Serving (approx 400g)'}</span>
            </div>
          </div>

          {/* Energy Banner */}
          <div className="flex items-center gap-4 bg-[#C7230F]/10 border-2 border-[#C7230F]/20 rounded-2xl p-5 mb-8">
            <div className="w-14 h-14 rounded-2xl bg-[#C7230F] flex items-center justify-center text-[#FFFFEF] shrink-0 shadow-md">
              <Flame size={28} />
            </div>
            <div>
              <div className="text-3xl font-black text-[#C7230F]">{item.calories} kcal</div>
              <div className="text-xs font-bold text-[#C7230F]/80">Total Energy per serving</div>
            </div>
          </div>

          {/* Macro Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-6 mb-8">
            {/* Protein */}
            <div className="bg-[#FFFFEF] border-2 border-[#C7230F]/20 rounded-2xl p-5 text-center flex flex-col justify-between">
              <div>
                <Beef size={26} className="text-[#C7230F] mx-auto mb-2" />
                <div className="text-3xl font-black text-[#C7230F] mb-1">{item.protein_g}g</div>
                <div className="text-xs font-black text-[#C7230F] uppercase tracking-wider mb-3">PROTEIN</div>
              </div>
              <div>
                <div className="w-full bg-[#C7230F]/15 rounded-full h-2.5 overflow-hidden mb-1.5">
                  <div className="bg-[#C7230F] h-full rounded-full" style={{ width: `${proteinPct}%` }} />
                </div>
                <div className="text-[11px] font-extrabold text-[#C7230F]/70">{proteinPct}% of macro profile</div>
              </div>
            </div>

            {/* Carbs */}
            <div className="bg-[#FFFFEF] border-2 border-[#C7230F]/20 rounded-2xl p-5 text-center flex flex-col justify-between">
              <div>
                <Wheat size={26} className="text-[#C7230F] mx-auto mb-2" />
                <div className="text-3xl font-black text-[#C7230F] mb-1">{item.carbs_g}g</div>
                <div className="text-xs font-black text-[#C7230F] uppercase tracking-wider mb-3">CARBOHYDRATES</div>
              </div>
              <div>
                <div className="w-full bg-[#C7230F]/15 rounded-full h-2.5 overflow-hidden mb-1.5">
                  <div className="bg-[#C7230F] h-full rounded-full" style={{ width: `${carbsPct}%` }} />
                </div>
                <div className="text-[11px] font-extrabold text-[#C7230F]/70">{carbsPct}% of macro profile</div>
              </div>
            </div>

            {/* Fat */}
            <div className="bg-[#FFFFEF] border-2 border-[#C7230F]/20 rounded-2xl p-5 text-center flex flex-col justify-between">
              <div>
                <Droplets size={26} className="text-[#C7230F] mx-auto mb-2" />
                <div className="text-3xl font-black text-[#C7230F] mb-1">{item.fat_g}g</div>
                <div className="text-xs font-black text-[#C7230F] uppercase tracking-wider mb-3">HEALTHY FATS</div>
              </div>
              <div>
                <div className="w-full bg-[#C7230F]/15 rounded-full h-2.5 overflow-hidden mb-1.5">
                  <div className="bg-[#C7230F] h-full rounded-full" style={{ width: `${fatPct}%` }} />
                </div>
                <div className="text-[11px] font-extrabold text-[#C7230F]/70">{fatPct}% of macro profile</div>
              </div>
            </div>
          </div>
        </div>

        {/* Fresh Ingredients & Culinary Info */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 mb-12">
          {/* Ingredients List */}
          <div className="lg:col-span-2 bg-white rounded-3xl border-2 border-[#C7230F]/20 p-6 sm:p-8 shadow-xs">
            <h3 className="text-xl font-black text-[#C7230F] mb-4 flex items-center gap-2">
              <ChefHat size={22} /> Key Fresh Ingredients
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {(item.ingredients || []).map((ing, idx) => (
                <div
                  key={idx}
                  className="flex items-center gap-3 bg-[#FFFFEF] border border-[#C7230F]/20 p-3.5 rounded-2xl text-xs font-extrabold text-[#C7230F]"
                >
                  <CheckCircle2 size={16} className="text-[#C7230F] shrink-0" />
                  <span>{ing}</span>
                </div>
              ))}
            </div>
          </div>

          {/* Dietary & Allergen Box */}
          <div className="bg-white rounded-3xl border-2 border-[#C7230F]/20 p-6 sm:p-8 shadow-xs flex flex-col justify-between">
            <div>
              <h3 className="text-xl font-black text-[#C7230F] mb-4 flex items-center gap-2">
                <AlertCircle size={22} /> Dietary & Allergens
              </h3>
              <div className="flex flex-col gap-3 mb-6">
                <div className="bg-[#FFFFEF] border border-[#C7230F]/20 p-3.5 rounded-2xl">
                  <div className="text-[11px] font-black uppercase text-[#C7230F]/70 mb-1">ALLERGEN INFORMATION</div>
                  <div className="text-xs font-extrabold text-[#C7230F]">
                    {item.allergens && item.allergens.length > 0 ? item.allergens.join(', ') : '100% Halal (Nut-Free)'}
                  </div>
                </div>

                <div className="bg-[#FFFFEF] border border-[#C7230F]/20 p-3.5 rounded-2xl">
                  <div className="text-[11px] font-black uppercase text-[#C7230F]/70 mb-1">PREPARATION GUARANTEE</div>
                  <div className="text-xs font-extrabold text-[#C7230F]">
                    Cooked Fresh to Order • Zero Artificial Flavors
                  </div>
                </div>
              </div>
            </div>

            <div className="bg-[#C7230F] text-[#FFFFEF] p-4 rounded-2xl text-center text-xs font-black">
              ✦ 100% Quality & Hygiene Inspected
            </div>
          </div>
        </div>

        {/* Related Items */}
        {related.length > 0 && (
          <div>
            <h2 className="text-xl sm:text-2xl font-black text-[#C7230F] mb-6">
              You May Also Like
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-6">
              {related.map((r) => (
                <Link key={r.id} href={`/menu/${r.id}`} className="no-underline text-inherit block">
                  <div className="bg-white rounded-3xl p-3 border-2 border-[#C7230F]/20 shadow-xs hover:shadow-md transition-all">
                    <div className="relative h-44 rounded-2xl overflow-hidden mb-3">
                      {r.image_url && (
                        <Image src={r.image_url} alt={r.name} fill className="object-cover" unoptimized />
                      )}
                    </div>
                    <div className="font-extrabold text-sm text-[#C7230F] truncate mb-1">{r.name}</div>
                    <div className="font-black text-base text-[#C7230F]">{formatPrice(r.price)}</div>
                  </div>
                </Link>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
