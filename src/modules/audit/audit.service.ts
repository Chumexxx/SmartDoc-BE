import type { Request } from 'express';
import type { AuditLog, Prisma } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { logger } from '../../core/logging/logger.js';
import { sha256 } from '../../core/security/crypto.js';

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
const CHAIN_LOCK = 730_201; // pg advisory lock id: serialises appends so the chain has no forks

/**
 * Append-only, tamper-evident access log.
 *  - A database trigger rejects UPDATE / DELETE / TRUNCATE on the table.
 *  - Every entry also stores sha256(previous entry's hash + this entry), so anyone who bypasses the
 *    trigger (e.g. a database owner disabling it) and edits or removes a row breaks the chain, which
 *    GET /admin/audit/verify detects.
 * Writes are awaited so that a request touching health data cannot succeed without leaving a trail.
 */
export async function audit(req: Request | null, entry: AuditEntry, actor?: { userId: string; role: string } | null) {
  const a = actor ?? req?.auth ?? null;
  // Round-trip through JSON so we hash exactly what the database will store (undefined keys dropped, dates as strings).
  const metadata = entry.metadata === undefined ? null : (JSON.parse(JSON.stringify(entry.metadata)) as Prisma.InputJsonValue);
  const row = {
    actorId: a?.userId ?? null,
    actorRole: (a?.role as AuditLog['actorRole']) ?? null,
    action: entry.action,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId ?? null,
    patientId: entry.patientId ?? null,
    ip: req?.ip ?? null,
    userAgent: req?.headers['user-agent']?.slice(0, 300) ?? null,
    metadata: metadata as AuditLog['metadata'],
    createdAt: new Date(),
  };
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CHAIN_LOCK})`;
      const last = await tx.auditLog.findFirst({ where: { hash: { not: null } }, orderBy: { id: 'desc' }, select: { hash: true } });
      const prevHash = last?.hash ?? GENESIS;
      await tx.auditLog.create({
        data: { ...row, metadata: metadata ?? undefined, prevHash, hash: entryHash(prevHash, row) },
      });
    });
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
  const unchained = await prisma.auditLog.count({ where: { hash: null } });
  let expectedPrev = GENESIS;
  let checked = 0;
  let cursor: bigint | undefined;
  for (;;) {
    const batch = await prisma.auditLog.findMany({
      where: { hash: { not: null }, ...(cursor !== undefined ? { id: { gt: cursor } } : {}) },
      orderBy: { id: 'asc' },
      take: 2000,
    });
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
