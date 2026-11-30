import { Router } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { defineRoute } from '../../core/http/define-route.js';
import { cached, compare, metricDto, num, pct, toDistribution } from '../analytics/analytics.metrics.js';
import { rangeDto, rangeQuery, resolveRange, toRangeDto, type ResolvedRange, type Window } from '../analytics/analytics.range.js';
import { SUPPORT_CATEGORIES, SUPPORT_SLA_HOURS } from './support.config.js';
import { breached } from './support.service.js';

/** Support desk metrics on the same Lagos-time period engine as the platform analytics. Merged tickets excluded. */
export const supportMetricsRouter = Router();

const between = (w: Window) => ({ gte: w.from, lt: w.toExclusive });
const lagosBucket = (unit: string, col: Prisma.Sql) => Prisma.sql`to_char(date_trunc(${unit}, ${col} + interval '1 hour'), 'YYYY-MM-DD')`;

async function totals(w: Window) {
  const cohort = await prisma.supportTicket.findMany({
    where: { createdAt: between(w), mergedIntoId: null },
    select: { priority: true, status: true, createdAt: true, firstResponseAt: true, resolvedAt: true, reopenedCount: true, source: true },
  });
  const [resolvedInPeriod, csat] = await Promise.all([
    prisma.supportTicket.count({ where: { resolvedAt: between(w), mergedIntoId: null } }),
    prisma.supportTicket.aggregate({ where: { csatAt: between(w) }, _avg: { csatRating: true }, _count: { csatRating: true } }),
  ]);
  const breachedN = cohort.filter((t) => breached(t)).length;
  const everResolved = cohort.filter((t) => t.resolvedAt || t.reopenedCount > 0);
  return {
    opened: cohort.length,
    resolved: resolvedInPeriod,
    slaBreachedPct: pct(breachedN, cohort.length),
    reopenRatePct: pct(everResolved.filter((t) => t.reopenedCount > 0).length, everResolved.length),
    csatAverage: csat._avg.csatRating === null ? null : Math.round(csat._avg.csatRating * 100) / 100,
    csatResponses: csat._count.csatRating,
    contactFormSharePct: pct(cohort.filter((t) => t.source === 'CONTACT_FORM').length, cohort.length),
  };
}

const hoursDist = (w: Window, col: 'firstResponseAt' | 'resolvedAt') =>
  prisma.$queryRaw<{ n: bigint; avg: number | null; p50: number | null; p90: number | null }[]>(Prisma.sql`
    SELECT COUNT(${Prisma.raw(`"${col}"`)}) AS n,
      AVG(EXTRACT(EPOCH FROM ${Prisma.raw(`"${col}"`)} - "createdAt") / 3600) AS avg,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ${Prisma.raw(`"${col}"`)} - "createdAt") / 3600) AS p50,
      percentile_cont(0.9) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ${Prisma.raw(`"${col}"`)} - "createdAt") / 3600) AS p90
    FROM "SupportTicket" WHERE "mergedIntoId" IS NULL AND "createdAt" >= ${w.from} AND "createdAt" < ${w.toExclusive} AND ${Prisma.raw(`"${col}"`)} IS NOT NULL`);

const hoursDistDto = z.object({ n: z.number(), avg: z.number().nullable(), p50: z.number().nullable(), p90: z.number().nullable() });
const toHours = (r: { n: bigint; avg: number | null; p50: number | null; p90: number | null } | undefined) => {
  const d = toDistribution(r);
  const r1 = (v: unknown) => (v == null ? null : Math.round(Number(v) * 10) / 10);
  return { n: d.n, avg: r1(r?.avg), p50: r1(r?.p50), p90: r1(r?.p90) };
};

async function compute(r: ResolvedRange) {
  const [cur, prev, first, resolution, series, byCategory, byAgent, openNow, csatDist] = await Promise.all([
    totals(r),
    r.previous ? totals(r.previous) : Promise.resolve(null),
    hoursDist(r, 'firstResponseAt'),
    hoursDist(r, 'resolvedAt'),
    prisma.$queryRaw<{ bucket: string; opened: bigint; resolved: bigint }[]>(Prisma.sql`
      SELECT b.bucket, COALESCE(o.n, 0) AS opened, COALESCE(s.n, 0) AS resolved FROM
        (SELECT DISTINCT ${lagosBucket(r.groupBy, Prisma.sql`"createdAt"`)} AS bucket FROM "SupportTicket" WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.toExclusive}
         UNION SELECT DISTINCT ${lagosBucket(r.groupBy, Prisma.sql`"resolvedAt"`)} FROM "SupportTicket" WHERE "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.toExclusive}) b
      LEFT JOIN (SELECT ${lagosBucket(r.groupBy, Prisma.sql`"createdAt"`)} AS bucket, COUNT(*) n FROM "SupportTicket" WHERE "mergedIntoId" IS NULL AND "createdAt" >= ${r.from} AND "createdAt" < ${r.toExclusive} GROUP BY 1) o ON o.bucket = b.bucket
      LEFT JOIN (SELECT ${lagosBucket(r.groupBy, Prisma.sql`"resolvedAt"`)} AS bucket, COUNT(*) n FROM "SupportTicket" WHERE "mergedIntoId" IS NULL AND "resolvedAt" >= ${r.from} AND "resolvedAt" < ${r.toExclusive} GROUP BY 1) s ON s.bucket = b.bucket`),
    prisma.supportTicket.findMany({ where: { createdAt: between(r), mergedIntoId: null }, select: { category: true, priority: true, status: true, createdAt: true, firstResponseAt: true, resolvedAt: true, csatRating: true, assignedToId: true } }),
    null,
    prisma.supportTicket.findMany({ where: { status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_ON_USER'] }, mergedIntoId: null }, select: { createdAt: true, priority: true, status: true } }),
    prisma.supportTicket.groupBy({ by: ['csatRating'], where: { csatAt: between(r) }, _count: true }),
  ]);
  void byAgent;

  const groupStats = <K extends string>(key: (t: (typeof byCategory)[number]) => K | null) => {
    const m = new Map<K, typeof byCategory>();
    for (const t of byCategory) {
      const k = key(t);
      if (k === null) continue;
      m.set(k, [...(m.get(k) ?? []), t]);
    }
    return [...m.entries()].map(([k, ts]) => {
      const fr = ts.filter((t) => t.firstResponseAt).map((t) => (t.firstResponseAt!.getTime() - t.createdAt.getTime()) / 3600_000).sort((a, b) => a - b);
      const rated = ts.filter((t) => t.csatRating);
      return {
        key: k,
        opened: ts.length,
        resolved: ts.filter((t) => t.resolvedAt).length,
        breached: ts.filter((t) => breached(t)).length,
        medianFirstResponseHours: fr.length ? Math.round(fr[Math.floor((fr.length - 1) / 2)]! * 10) / 10 : null,
        csatAverage: rated.length ? Math.round((rated.reduce((s, t) => s + t.csatRating!, 0) / rated.length) * 100) / 100 : null,
      };
    });
  };

  const agentIds = [...new Set(byCategory.map((t) => t.assignedToId).filter((x): x is string => !!x))];
  const agents = new Map((await prisma.user.findMany({ where: { id: { in: agentIds } }, select: { id: true, firstName: true, lastName: true } })).map((u) => [u.id, `${u.firstName} ${u.lastName}`]));
  const now = Date.now();
  const age = (t: { createdAt: Date }) => (now - t.createdAt.getTime()) / 86400_000;
  const BUCKETS = [
    ['lt_1d', 'Under 1 day', 0, 1],
    ['d1_3', '1–3 days', 1, 3],
    ['d3_7', '3–7 days', 3, 7],
    ['d7_14', '7–14 days', 7, 14],
    ['gt_14d', 'Over 14 days', 14, Infinity],
  ] as const;
  const seriesMap = new Map(series.map((s) => [s.bucket, s]));

  return {
    totals: compare(cur, prev),
    firstResponseHours: toHours(first[0]),
    resolutionHours: toHours(resolution[0]),
    targets: Object.fromEntries(Object.entries(SUPPORT_SLA_HOURS).map(([k, v]) => [k, v])) as Record<'URGENT' | 'HIGH' | 'NORMAL' | 'LOW', { firstResponse: number; resolution: number }>,
    series: r.buckets.map((b) => ({ bucket: b, opened: num(seriesMap.get(b)?.opened), resolved: num(seriesMap.get(b)?.resolved) })),
    byCategory: groupStats((t) => t.category).map((g) => ({ ...g, label: SUPPORT_CATEGORIES[g.key].label })).sort((a, b) => b.opened - a.opened),
    byAgent: groupStats((t) => t.assignedToId ?? 'unassigned').map((g) => ({ ...g, name: g.key === 'unassigned' ? 'Unassigned' : (agents.get(g.key) ?? 'Former agent') })).sort((a, b) => b.opened - a.opened),
    backlog: {
      open: openNow.length,
      waitingOnRequester: openNow.filter((t) => t.status === 'WAITING_ON_USER').length,
      urgent: openNow.filter((t) => t.priority === 'URGENT').length,
      buckets: BUCKETS.map(([key, label, lo, hi]) => ({ key, label, count: openNow.filter((t) => age(t) >= lo && age(t) < hi).length })),
    },
    csatDistribution: [1, 2, 3, 4, 5].map((n) => ({ rating: n, count: csatDist.find((c) => c.csatRating === n)?._count ?? 0 })),
  };
}

const groupDto = z.object({ key: z.string(), opened: z.number(), resolved: z.number(), breached: z.number(), medianFirstResponseHours: z.number().nullable(), csatAverage: z.number().nullable() });
defineRoute(supportMetricsRouter, '/admin/support', {
  tags: ['Admin support'],
  admin: true,
  permissions: ['admin:support:manage'],
  method: 'get',
  path: '/metrics',
  summary: 'Support desk performance: volume, response and resolution times (p50/p90), SLA, reopen rate, satisfaction, by category and agent, backlog age',
  query: rangeQuery,
  response: z.object({
    range: rangeDto,
    totals: z.object({ opened: metricDto, resolved: metricDto, slaBreachedPct: metricDto, reopenRatePct: metricDto, csatAverage: metricDto, csatResponses: metricDto, contactFormSharePct: metricDto }),
    firstResponseHours: hoursDistDto,
    resolutionHours: hoursDistDto,
    targets: z.record(z.string(), z.object({ firstResponse: z.number(), resolution: z.number() })),
    series: z.array(z.object({ bucket: z.string(), opened: z.number(), resolved: z.number() })),
    byCategory: z.array(groupDto.extend({ label: z.string() })),
    byAgent: z.array(groupDto.extend({ name: z.string() })),
    backlog: z.object({ open: z.number(), waitingOnRequester: z.number(), urgent: z.number(), buckets: z.array(z.object({ key: z.string(), label: z.string(), count: z.number() })) }),
    csatDistribution: z.array(z.object({ rating: z.number(), count: z.number() })),
  }),
  handler: async ({ query }) => {
    const r = resolveRange(query);
    const data = await cached(`support:${query.period}:${query.from ?? ''}:${query.to ?? ''}:${query.compare}:${query.groupBy}`, () => compute(r));
    return { range: toRangeDto(r), ...data };
  },
});
