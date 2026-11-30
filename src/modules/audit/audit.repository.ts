import type { AuditLog, Prisma } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';

/** Serialises appends so each entry chains to the one before it. */
const CHAIN_LOCK = 730201;

/** Data access for the append-only, hash-chained audit log. (UPDATE/DELETE/TRUNCATE are blocked by a DB trigger.) */
export const auditRepository = {
  /** Append one entry under an advisory lock: read the last hash, compute this entry's hash, insert. */
  appendChained: (row: Omit<Prisma.AuditLogUncheckedCreateInput, 'prevHash' | 'hash'>, hashWith: (prevHash: string) => string, genesis: string) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CHAIN_LOCK})`;
      const last = await tx.auditLog.findFirst({ where: { hash: { not: null } }, orderBy: { id: 'desc' }, select: { hash: true } });
      const prevHash = last?.hash ?? genesis;
      await tx.auditLog.create({ data: { ...row, prevHash, hash: hashWith(prevHash) } });
    }),

  countUnchained: () => prisma.auditLog.count({ where: { hash: null } }),
  /** The next batch of chained entries, oldest first, after `cursor`. */
  chainedBatch: (cursor: bigint | undefined, take = 2000): Promise<AuditLog[]> =>
    prisma.auditLog.findMany({ where: { hash: { not: null }, ...(cursor !== undefined ? { id: { gt: cursor } } : {}) }, orderBy: { id: 'asc' }, take }),

  page: (where: Prisma.AuditLogWhereInput, skip: number, take: number) => prisma.auditLog.findMany({ where, orderBy: { id: 'desc' }, skip, take }),
  count: (where: Prisma.AuditLogWhereInput) => prisma.auditLog.count({ where }),
  people: (ids: string[]) => prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true, email: true, role: true } }),
  /** User ids whose name or email contains the text (for free-text actor / patient filters). */
  idsMatching: async (text: string) =>
    (
      await prisma.user.findMany({
        where: { OR: [{ email: { contains: text, mode: 'insensitive' } }, { firstName: { contains: text, mode: 'insensitive' } }, { lastName: { contains: text, mode: 'insensitive' } }] },
        select: { id: true },
        take: 500,
      })
    ).map((u) => u.id),
};
