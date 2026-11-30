import { Prisma } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import type { Window } from '../analytics/analytics.range.js';

const between = (w: Window) => ({ gte: w.from, lt: w.toExclusive });
const lagosBucket = (unit: string, col: Prisma.Sql) => Prisma.sql`to_char(date_trunc(${unit}, ${col} + interval '1 hour'), 'YYYY-MM-DD')`;
type DistRow = { n: bigint; avg: number | null; p50: number | null; p90: number | null };

/** Read-model queries for support desk metrics (merged tickets excluded; days are Lagos days). */
export const supportMetricsRepository = {
  cohort: (w: Window) =>
    prisma.supportTicket.findMany({
      where: { createdAt: between(w), mergedIntoId: null },
      select: { category: true, priority: true, status: true, source: true, createdAt: true, firstResponseAt: true, resolvedAt: true, reopenedCount: true, csatRating: true, assignedToId: true },
    }),
  resolvedIn: (w: Window) => prisma.supportTicket.count({ where: { resolvedAt: between(w), mergedIntoId: null } }),
  csatIn: (w: Window) => prisma.supportTicket.aggregate({ where: { csatAt: between(w) }, _avg: { csatRating: true }, _count: { csatRating: true } }),
  csatDistribution: (w: Window) => prisma.supportTicket.groupBy({ by: ['csatRating'], where: { csatAt: between(w) }, _count: true }),
  openNow: () => prisma.supportTicket.findMany({ where: { status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_ON_USER'] }, mergedIntoId: null }, select: { createdAt: true, priority: true, status: true } }),
  agentNames: (ids: string[]) => prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } }),

  /** Hours from opening to `col`, as count / mean / median / 90th percentile. */
  hoursTo: (w: Window, col: 'firstResponseAt' | 'resolvedAt') =>
    prisma.$queryRaw<DistRow[]>(Prisma.sql`
      SELECT COUNT(${Prisma.raw(`"${col}"`)}) AS n,
        AVG(EXTRACT(EPOCH FROM ${Prisma.raw(`"${col}"`)} - "createdAt") / 3600) AS avg,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ${Prisma.raw(`"${col}"`)} - "createdAt") / 3600) AS p50,
        percentile_cont(0.9) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ${Prisma.raw(`"${col}"`)} - "createdAt") / 3600) AS p90
      FROM "SupportTicket" WHERE "mergedIntoId" IS NULL AND "createdAt" >= ${w.from} AND "createdAt" < ${w.toExclusive} AND ${Prisma.raw(`"${col}"`)} IS NOT NULL`),

  /** Opened and resolved per bucket (day / week / month), Lagos time. */
  series: (w: Window, unit: string) =>
    prisma.$queryRaw<{ bucket: string; opened: bigint; resolved: bigint }[]>(Prisma.sql`
      SELECT b.bucket, COALESCE(o.n, 0) AS opened, COALESCE(s.n, 0) AS resolved FROM
        (SELECT DISTINCT ${lagosBucket(unit, Prisma.sql`"createdAt"`)} AS bucket FROM "SupportTicket" WHERE "createdAt" >= ${w.from} AND "createdAt" < ${w.toExclusive}
         UNION SELECT DISTINCT ${lagosBucket(unit, Prisma.sql`"resolvedAt"`)} FROM "SupportTicket" WHERE "resolvedAt" >= ${w.from} AND "resolvedAt" < ${w.toExclusive}) b
      LEFT JOIN (SELECT ${lagosBucket(unit, Prisma.sql`"createdAt"`)} AS bucket, COUNT(*) n FROM "SupportTicket" WHERE "mergedIntoId" IS NULL AND "createdAt" >= ${w.from} AND "createdAt" < ${w.toExclusive} GROUP BY 1) o ON o.bucket = b.bucket
      LEFT JOIN (SELECT ${lagosBucket(unit, Prisma.sql`"resolvedAt"`)} AS bucket, COUNT(*) n FROM "SupportTicket" WHERE "mergedIntoId" IS NULL AND "resolvedAt" >= ${w.from} AND "resolvedAt" < ${w.toExclusive} GROUP BY 1) s ON s.bucket = b.bucket`),
};
