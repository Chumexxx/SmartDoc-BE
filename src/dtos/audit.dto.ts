import { z } from 'zod';
import { toCsv } from '../utils/csv.js';

export const auditFilters = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  /** Free-text: matches the actor's name or email */
  actor: z.string().trim().max(100).optional(),
  actorId: z.uuid().optional(),
  /** Free-text: matches the patient's name or email */
  patient: z.string().trim().max(100).optional(),
  patientId: z.uuid().optional(),
  /** Action prefix, e.g. "patient." or "admin.user" */
  action: z.string().trim().max(100).optional(),
  resourceType: z.string().trim().max(50).optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  clinicalOnly: z.coerce.boolean().default(false),
});
export type AuditFilters = z.output<typeof auditFilters>;

const person = z.object({ id: z.string(), name: z.string(), email: z.string().nullable(), role: z.string() });
export const auditRowDto = z.object({
  id: z.string(),
  at: z.string(),
  action: z.string(),
  description: z.string(),
  clinical: z.boolean(),
  actor: person.nullable(),
  patient: person.omit({ role: true }).nullable(),
  resourceType: z.string(),
  resourceId: z.string().nullable(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  metadata: z.unknown().nullable(),
  hash: z.string().nullable(),
});
export type AuditRow = z.input<typeof auditRowDto>;

/** Audit rows as CSV (every cell protected against spreadsheet formula injection). */
export const auditCsv = (items: AuditRow[]) =>
  toCsv(
    items.map((r) => ({
      id: r.id,
      time: r.at,
      action: r.action,
      description: r.description,
      actor: r.actor?.name,
      actor_email: r.actor?.email,
      actor_role: r.actor?.role,
      patient: r.patient?.name,
      resource_type: r.resourceType,
      resource_id: r.resourceId,
      ip: r.ip,
      metadata: r.metadata,
      hash: r.hash,
    })),
    ['id', 'time', 'action', 'description', 'actor', 'actor_email', 'actor_role', 'patient', 'resource_type', 'resource_id', 'ip', 'metadata', 'hash'],
  );

// ─── Contracts (platform admin audit trail) ────────────────────────────────

export const searchAudit = { query: auditFilters, response: z.object({ items: z.array(auditRowDto), total: z.number() }) };
export const verifyAudit = {
  response: z.object({ ok: z.boolean(), checked: z.number(), unchained: z.number(), firstBrokenId: z.string().nullable(), problem: z.string().nullable(), lastHash: z.string().nullable(), verifiedAt: z.string() }),
};
export const exportAudit = { query: auditFilters.omit({ page: true, pageSize: true }) };
