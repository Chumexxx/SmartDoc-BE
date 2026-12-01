import type { Prisma } from '@prisma/client';
import { prisma } from '../database/prisma.js';

export type RegistryRow = Omit<Prisma.FacilityRegistryEntryCreateInput, 'id' | 'importedAt' | 'updatedAt' | 'hospital'>;

/** Nigeria's Health Facility Registry, as imported into SmartDoc. */
export const facilityRegistryRepository = {
  /** Name (or code) search, optionally within a state. Claimed facilities are included and flagged. */
  search: (q: string, state: string | undefined, limit: number) =>
    prisma.facilityRegistryEntry.findMany({
      where: {
        AND: [
          { OR: [{ name: { contains: q, mode: 'insensitive' } }, { facilityCode: { equals: q, mode: 'insensitive' } }] },
          state ? { state: { equals: state, mode: 'insensitive' } } : {},
        ],
      },
      include: { hospital: { select: { id: true, closedAt: true } } },
      orderBy: { name: 'asc' },
      take: limit,
    }),

  byCode: (facilityCode: string) =>
    prisma.facilityRegistryEntry.findFirst({ where: { facilityCode: { equals: facilityCode.trim(), mode: 'insensitive' } }, include: { hospital: { select: { id: true, closedAt: true } } } }),

  /** Insert new facilities and refresh existing ones (matched by facility code). Never touches which hospital claimed a facility. */
  async upsertMany(rows: RegistryRow[]) {
    let created = 0;
    let updated = 0;
    for (const chunk of chunks(rows, 500)) {
      const existing = new Set((await prisma.facilityRegistryEntry.findMany({ where: { facilityCode: { in: chunk.map((r) => r.facilityCode) } }, select: { facilityCode: true } })).map((e) => e.facilityCode));
      await prisma.$transaction(chunk.map((r) => prisma.facilityRegistryEntry.upsert({ where: { facilityCode: r.facilityCode }, create: r, update: { ...r, importedAt: new Date() } })));
      for (const r of chunk) {
        if (existing.has(r.facilityCode)) updated++;
        else created++;
      }
    }
    return { created, updated };
  },

  stats: async () => {
    const [total, claimed, byState, lastImport] = await Promise.all([
      prisma.facilityRegistryEntry.count(),
      prisma.facilityRegistryEntry.count({ where: { hospital: { isNot: null } } }),
      prisma.facilityRegistryEntry.groupBy({ by: ['state'], _count: true, orderBy: { state: 'asc' } }),
      prisma.facilityRegistryEntry.aggregate({ _max: { importedAt: true } }),
    ]);
    return { total, claimed, byState: byState.map((s) => ({ state: s.state, facilities: s._count })), lastImportAt: lastImport._max.importedAt };
  },
};

function chunks<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}
