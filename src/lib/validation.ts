import { z } from 'zod'

/**
 * Pure validation helpers (no framework imports) shared by API routes and unit tests.
 */

const ALLOWED_IMAGE_HOSTS = ['images.unsplash.com']
const MAX_DATA_URL_CHARS = 600_000 // ~450 KB of image data after base64

/** Accepts: same-site paths under /items,/posters, https images on allow-listed hosts / Supabase storage,
 *  and small base64 raster images. Rejects javascript:, data:text/html, svg, protocol-relative, etc. */
export function isSafeImageUrl(value: string): boolean {
  if (!value || value.length > MAX_DATA_URL_CHARS) return false
  if (value.startsWith('/')) {
    return /^\/(items|posters)\/[A-Za-z0-9._\-/]+$/.test(value) && !value.includes('..') && !value.startsWith('//')
  }
  if (value.startsWith('data:')) {
    return /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(value)
  }
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:') return false
    if (ALLOWED_IMAGE_HOSTS.includes(url.hostname)) return true
    return url.hostname.endsWith('.supabase.co') || url.hostname.endsWith('.supabase.in')
  } catch {
    return false
  }
}

export const imageUrlSchema = z.string().max(MAX_DATA_URL_CHARS).refine(isSafeImageUrl, 'Unsupported image URL')

const category = z.string().regex(/^[a-z][a-z_]{1,29}$/)
const tag = z.string().trim().min(1).max(4000)

export const menuItemFields = {
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(2000),
  price: z.number().min(0).max(100000),
  calories: z.number().int().min(0).max(5000),
  protein_g: z.number().min(0).max(500),
  carbs_g: z.number().min(0).max(1000),
  fat_g: z.number().min(0).max(500),
  tags: z.array(tag).max(40),
  category,
  image_url: imageUrlSchema,
  is_featured: z.boolean(),
  sort_order: z.number().int().min(0).max(100000),
  status: z.enum(['active', 'inactive', 'pending', 'rejected']),
}

export const menuCreateSchema = z
  .object({
    name: menuItemFields.name,
    description: menuItemFields.description.optional(),
    price: menuItemFields.price,
    calories: menuItemFields.calories,
    protein_g: menuItemFields.protein_g.optional(),
    carbs_g: menuItemFields.carbs_g.optional(),
    fat_g: menuItemFields.fat_g.optional(),
    tags: menuItemFields.tags.optional(),
    category: menuItemFields.category.optional(),
    image_url: menuItemFields.image_url.optional(),
    is_featured: menuItemFields.is_featured.optional(),
    sort_order: menuItemFields.sort_order.optional(),
    status: menuItemFields.status.optional(),
  })
  .strict()

export const menuUpdateSchema = z
  .object({
    name: menuItemFields.name,
    description: menuItemFields.description,
    price: menuItemFields.price,
    calories: menuItemFields.calories,
    protein_g: menuItemFields.protein_g,
    carbs_g: menuItemFields.carbs_g,
    fat_g: menuItemFields.fat_g,
    tags: menuItemFields.tags,
    category: menuItemFields.category,
    image_url: menuItemFields.image_url,
    is_featured: menuItemFields.is_featured,
    sort_order: menuItemFields.sort_order,
    status: menuItemFields.status,
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'No fields to update')

const isoDate = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid date')
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)

const dealBase = z.object({
  title: z.string().trim().min(2).max(120),
  description: z.string().trim().max(1000).optional(),
  discount_type: z.enum(['percentage', 'flat']),
  discount_value: z.number().positive().max(1_000_000),
  applies_to: z.enum(['storewide', 'item', 'category']),
  item_id: uuid.nullable().optional(),
  category: category.nullable().optional(),
  min_order_amount: z.number().min(0).max(1_000_000).optional(),
  max_discount_amount: z.number().positive().max(1_000_000).nullable().optional(),
  image_url: imageUrlSchema.nullable().optional(),
  starts_at: isoDate.optional(),
  ends_at: isoDate.nullable().optional(),
  is_active: z.boolean().optional(),
})

interface DealShape {
  discount_type?: string
  discount_value?: number
  applies_to?: string
  item_id?: string | null
  category?: string | null
  starts_at?: string
  ends_at?: string | null
}

function dealRules<S extends z.ZodType<DealShape>>(schema: S) {
  return schema.superRefine((v, ctx) => {
    if (v.discount_type === 'percentage' && v.discount_value !== undefined && v.discount_value > 100) {
      ctx.addIssue({ code: 'custom', message: 'A percentage discount cannot exceed 100%.' })
    }
    if (v.applies_to === 'item' && !v.item_id) ctx.addIssue({ code: 'custom', message: 'An item deal needs an item.' })
    if (v.applies_to === 'category' && !v.category) ctx.addIssue({ code: 'custom', message: 'A category deal needs a category.' })
    if (v.starts_at && v.ends_at && Date.parse(v.ends_at) <= Date.parse(v.starts_at)) {
      ctx.addIssue({ code: 'custom', message: 'The end date must be after the start date.' })
    }
  })
}

export const dealCreateSchema = dealRules(dealBase.strict())
export const dealUpdateSchema = dealRules(dealBase.partial().strict())

export const subscriptionCreateSchema = z
  .object({
    user_name: z.string().trim().min(2).max(100),
    phone: z.string().trim().min(5).max(30),
    email: z.string().trim().email().max(254).optional(),
    package_plan: z.string().trim().min(2).max(200),
    start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    notes: z.string().trim().max(1000).optional(),
    customer_id: uuid.optional(),
    reason: z.string().trim().min(5).max(300),
  })
  .strict()

export const subscriptionUpdateSchema = z
  .object({
    status: z.enum(['active', 'paused', 'expired', 'cancelled']),
    reason: z.string().trim().min(5).max(300),
  })
  .strict()

export const paymentActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('verify'), received_amount: z.number().min(0).max(10_000_000).optional() }).strict(),
  z.object({ action: z.literal('reject'), reason: z.string().trim().min(5).max(300) }).strict(),
  z.object({ action: z.literal('request_refund'), reason: z.string().trim().min(5).max(300), expected_amount: z.number().min(0).max(10_000_000).optional() }).strict(),
  z.object({ action: z.literal('complete_refund'), refund_reference: z.string().trim().max(120).optional(), confirmed_amount: z.number().min(0).max(10_000_000).optional() }).strict(),
])

export const fulfilmentSchema = z
  .object({ status: z.enum(['confirmed', 'preparing', 'ready', 'out_for_delivery', 'delivered', 'cancelled']) })
  .strict()
