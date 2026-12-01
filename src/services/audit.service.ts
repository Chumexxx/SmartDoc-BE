import type { Request } from 'express';
import { requestMeta, type Actor, type RequestMeta } from '../models/request.model.js';
import type { AuditLog, Prisma } from '@prisma/client';
import { logger } from '../utils/logger.js';
import { sha256 } from '../security/crypto.js';
import { auditRepository as repo } from '../repositories/audit.repository.js';
import { describeAction, isClinicalAccess } from '../models/audit.model.js';
import { auditCsv, type AuditFilters, type AuditRow } from '../dtos/audit.dto.js';

export interface AuditEntry {
  action: string;
  resourceType: string;
  resourceId?: string | null;
  patientId?: string | null;
  metadata?: Prisma.InputJsonValue;
}

/** JSON with sorted keys, so the hash doesn't depend on how Postgres (jsonb) orders object keys. */
export function stableStringify(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

type Hashable = Pick<AuditLog, 'actorId' | 'actorRole' | 'action' | 'resourceType' | 'resourceId' | 'patientId' | 'ip' | 'userAgent' | 'metadata' | 'createdAt'>;

export function entryHash(prevHash: string, e: Hashable) {
  return sha256(
    prevHash +
      stableStringify([e.actorId, e.actorRole, e.action, e.resourceType, e.resourceId, e.patientId, e.ip, e.userAgent, e.metadata ?? null, e.createdAt.toISOString()]),
  );
}

export const GENESIS = 'smartdoc-audit-genesis';

/**
 * Append-only, tamper-evident access log.
 *  - A database trigger rejects UPDATE / DELETE / TRUNCATE on the table.
 *  - Every entry also stores sha256(previous entry's hash + this entry), so anyone who bypasses the trigger (e.g. a
 *    database owner disabling it) and edits or removes a row breaks the chain, which GET /admin/audit/verify detects.
 * Writes are awaited so that a request touching health data cannot succeed without leaving a trail.
 */
export async function audit(source: RequestMeta | Request | null, entry: AuditEntry, actor?: Actor | null) {
  const meta: RequestMeta | null = source && 'headers' in source ? requestMeta(source) : (source as RequestMeta | null);
  const a = actor !== undefined ? actor : (meta?.actor ?? null);
  // Round-trip through JSON so we hash exactly what the database will store (undefined keys dropped, dates as strings).
  const metadata = entry.metadata === undefined ? null : (JSON.parse(JSON.stringify(entry.metadata)) as Prisma.InputJsonValue);
  const row = {
    actorId: a?.userId ?? null,
    actorRole: (a?.role as AuditLog['actorRole']) ?? null,
    action: entry.action,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId ?? null,
    patientId: entry.patientId ?? null,
    ip: meta?.ip ?? null,
    userAgent: meta?.userAgent ?? null,
    metadata: metadata as AuditLog['metadata'],
    createdAt: new Date(),
  };
  try {
    await repo.appendChained({ ...row, metadata: metadata ?? undefined }, (prevHash) => entryHash(prevHash, row), GENESIS);
  } catch (err) {
    logger.error({ err, action: entry.action }, 'Failed to write audit log');
    throw err;
  }
}

export interface ChainReport {
  ok: boolean;
  checked: number;
  /** Entries written before hashing was introduced (not covered by the chain). */
  unchained: number;
  firstBrokenId: string | null;
  problem: string | null;
  lastHash: string | null;
}

/** Recompute every hash in order. Any edited, inserted or deleted entry shows up as a break. */
export async function verifyChain(): Promise<ChainReport> {
  const unchained = await repo.countUnchained();
  let expectedPrev = GENESIS;
  let checked = 0;
  let cursor: bigint | undefined;
  for (;;) {
    const batch = await repo.chainedBatch(cursor);
    if (!batch.length) break;
    for (const r of batch) {
      if (r.prevHash !== expectedPrev) {
        return { ok: false, checked, unchained, firstBrokenId: r.id.toString(), problem: 'An entry before this one was removed or reordered', lastHash: null };
      }
      if (entryHash(r.prevHash, r) !== r.hash) {
        return { ok: false, checked, unchained, firstBrokenId: r.id.toString(), problem: 'This entry was modified after it was written', lastHash: null };
      }
      expectedPrev = r.hash!;
      checked++;
    }
    cursor = batch[batch.length - 1]!.id;
  }
  return { ok: true, checked, unchained, firstBrokenId: null, problem: null, lastHash: checked ? expectedPrev : null };
}

const CLINICAL_PREFIXES = ['patient.', 'encounter.read', 'encounter.messages', 'encounter.summary', 'encounter.triage', 'file.download', 'prescription.', 'hospital.patients', 'hospital.encounters'];

/** Search the trail. `scopeActorIds` restricts results to actions by those users (hospital-scoped views). */
export async function queryAudit(f: AuditFilters, scopeActorIds?: string[]): Promise<{ items: AuditRow[]; total: number }> {
  const and: Prisma.AuditLogWhereInput[] = [];
  if (scopeActorIds) and.push({ actorId: { in: scopeActorIds } });
  if (f.actorId) and.push({ actorId: f.actorId });
  if (f.actor) and.push({ actorId: { in: await repo.idsMatching(f.actor) } });
  if (f.patientId) and.push({ patientId: f.patientId });
  if (f.patient) and.push({ patientId: { in: await repo.idsMatching(f.patient) } });
  if (f.action) and.push({ action: { startsWith: f.action } });
  if (f.resourceType) and.push({ resourceType: f.resourceType });
  if (f.from) and.push({ createdAt: { gte: new Date(f.from) } });
  if (f.to) and.push({ createdAt: { lte: new Date(f.to) } });
  if (f.clinicalOnly) and.push({ OR: CLINICAL_PREFIXES.map((p) => ({ action: { startsWith: p } })) });
  const where: Prisma.AuditLogWhereInput = and.length ? { AND: and } : {};

  const [rows, total] = await Promise.all([repo.page(where, (f.page - 1) * f.pageSize, f.pageSize), repo.count(where)]);
  const people = await repo.people([...new Set(rows.flatMap((r) => [r.actorId, r.patientId]).filter((x): x is string => !!x))]);
  const byId = new Map(people.map((p) => [p.id, p]));
  const items = rows.map((r) => {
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

/** The platform audit trail for SmartDoc admins. Reading, verifying and exporting it are themselves audited. */
export const auditTrailService = {
  async search(meta: RequestMeta, filters: AuditFilters) {
    const result = await queryAudit(filters);
    await audit(meta, { action: 'admin.audit.read', resourceType: 'audit', metadata: { filters: { ...filters } } });
    return result;
  },

  async verify(meta: RequestMeta) {
    const report = await verifyChain();
    await audit(meta, { action: 'admin.audit.verify', resourceType: 'audit', metadata: { ok: report.ok, checked: report.checked, firstBrokenId: report.firstBrokenId } });
    return { ...report, verifiedAt: new Date().toISOString() };
  },

  async exportCsv(meta: RequestMeta, filters: Omit<AuditFilters, 'page' | 'pageSize'>) {
    const { items, total } = await queryAudit({ ...filters, page: 1, pageSize: 10_000 });
    await audit(meta, { action: 'admin.audit.export', resourceType: 'audit', metadata: { filters: { ...filters }, rows: items.length, total } });
    return { filename: `smartdoc-audit-${new Date().toISOString().slice(0, 10)}.csv`, csv: auditCsv(items) };
  },
};
