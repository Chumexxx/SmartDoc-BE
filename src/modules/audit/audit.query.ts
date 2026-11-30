import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { describeAction, isClinicalAccess } from './audit.model.js';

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

const person = z.object({ id: z.string(), name: z.string(), email: z.string(), role: z.string() });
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

async function idsMatching(text: string) {
  const users = await prisma.user.findMany({
    where: { OR: [{ email: { contains: text, mode: 'insensitive' } }, { firstName: { contains: text, mode: 'insensitive' } }, { lastName: { contains: text, mode: 'insensitive' } }] },
    select: { id: true },
    take: 500,
  });
  return users.map((u) => u.id);
}

/** `scopeActorIds` restricts results to actions by those users (used for hospital-scoped views). */
export async function queryAudit(f: AuditFilters, scopeActorIds?: string[]) {
  const and: Prisma.AuditLogWhereInput[] = [];
  if (scopeActorIds) and.push({ actorId: { in: scopeActorIds } });
  if (f.actorId) and.push({ actorId: f.actorId });
  if (f.actor) and.push({ actorId: { in: await idsMatching(f.actor) } });
  if (f.patientId) and.push({ patientId: f.patientId });
  if (f.patient) and.push({ patientId: { in: await idsMatching(f.patient) } });
  if (f.action) and.push({ action: { startsWith: f.action } });
  if (f.resourceType) and.push({ resourceType: f.resourceType });
  if (f.from) and.push({ createdAt: { gte: new Date(f.from) } });
  if (f.to) and.push({ createdAt: { lte: new Date(f.to) } });
  if (f.clinicalOnly) {
    and.push({
      OR: ['patient.', 'encounter.read', 'encounter.messages', 'encounter.summary', 'encounter.triage', 'file.download', 'prescription.', 'hospital.patients', 'hospital.encounters'].map((p) => ({ action: { startsWith: p } })),
    });
  }
  const where: Prisma.AuditLogWhereInput = and.length ? { AND: and } : {};

  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({ where, orderBy: { id: 'desc' }, skip: (f.page - 1) * f.pageSize, take: f.pageSize }),
    prisma.auditLog.count({ where }),
  ]);
  const people = await prisma.user.findMany({
    where: { id: { in: [...new Set(rows.flatMap((r) => [r.actorId, r.patientId]).filter((x): x is string => !!x))] } },
    select: { id: true, firstName: true, lastName: true, email: true, role: true },
  });
  const byId = new Map(people.map((p) => [p.id, p]));
  const items: AuditRow[] = rows.map((r) => {
    const a = r.actorId ? byId.get(r.actorId) : undefined;
    const p = r.patientId ? byId.get(r.patientId) : undefined;
    return {
      id: r.id.toString(),
      at: r.createdAt.toISOString(),
      action: r.action,
      description: describeAction(r.action),
      clinical: isClinicalAccess(r.action),
      actor: a ? { id: a.id, name: `${a.firstName} ${a.lastName}`, email: a.email, role: r.actorRole ?? a.role } : null,
      patient: p ? { id: p.id, name: `${p.firstName} ${p.lastName}`, email: p.email } : null,
      resourceType: r.resourceType,
      resourceId: r.resourceId,
      ip: r.ip,
      userAgent: r.userAgent,
      metadata: r.metadata ?? null,
      hash: r.hash,
    };
  });
  return { items, total };
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
  // Neutralise spreadsheet formula injection and quote everything.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};

export function toCsv(items: AuditRow[]) {
  const header = ['id', 'time', 'action', 'description', 'actor', 'actor_email', 'actor_role', 'patient', 'resource_type', 'resource_id', 'ip', 'metadata', 'hash'];
  const lines = items.map((r) =>
    [r.id, r.at, r.action, r.description, r.actor?.name, r.actor?.email, r.actor?.role, r.patient?.name, r.resourceType, r.resourceId, r.ip, r.metadata, r.hash].map(csvCell).join(','),
  );
  return [header.join(','), ...lines].join('\r\n');
}
