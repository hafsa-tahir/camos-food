import { NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { apiError, jsonNoStore, mapDbError, handleUnexpected } from '@/lib/security/errors'

const ORDER_COLUMNS =
  'id, created_at, subtotal, discount_amount, total, credit_applied, status, fulfilment_status, payment_status, payment_method, delivery_address, notes, order_items(id, quantity, price_at_order, name_at_order, food_items(name, image_url))'

/** Same as GET /api/orders; kept for backwards compatibility with the orders page. */
export async function GET(_request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: userData, error: authError } = await supabase.auth.getUser()
    if (authError || !userData?.user) return apiError('Unauthorized', 401)

    const { data, error } = await supabase
      .from('orders')
      .select(ORDER_COLUMNS)
      .eq('customer_id', userData.user.id)
      .order('created_at', { ascending: false })
      .limit(100)
    if (error) return mapDbError(error)
    return jsonNoStore({ data: data || [] })
  } catch (err) {
    return handleUnexpected(err, 'orders:mine')
  }
}
