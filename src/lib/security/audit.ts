import 'server-only'
import { createServiceClient } from '@/lib/supabase/server'

export interface AuditEntry {
  actorId: string | null
  action: string
  resourceType?: string
  resourceId?: string
  before?: unknown
  after?: unknown
  requestId?: string
}

/** Strip anything that must never be written to an audit trail. */
function redact(value: unknown): unknown {
  if (value == null) return value
  const json = JSON.stringify(value, (key, v) =>
    /password|secret|token|authorization|service_role|payment_proof|image_url/i.test(key) ? '[redacted]' : v
  )
  return json && json.length > 20000 ? { truncated: true } : JSON.parse(json || 'null')
}

/** Audit failures are logged loudly but never break (or fake-succeed) the audited action's response. */
export async function writeAudit(entry: AuditEntry): Promise<void> {
  try {
    const supabase = await createServiceClient()
    const { error } = await supabase.from('admin_audit_logs').insert({
      actor_id: entry.actorId,
      action: entry.action,
      resource_type: entry.resourceType ?? null,
      resource_id: entry.resourceId ?? null,
      before_data: redact(entry.before) ?? null,
      after_data: redact(entry.after) ?? null,
      request_id: entry.requestId ?? null,
    })
    if (error) console.error('[audit] insert failed:', error.code)
  } catch (err) {
    console.error('[audit] unavailable:', err instanceof Error ? err.message : 'unknown')
  }
}

