import { cached, compare, num, pct, toDistribution } from '../analytics/analytics.metrics.js';
import { resolveRange, toRangeDto, type RangeQuery, type ResolvedRange, type Window } from '../analytics/analytics.range.js';
import { SUPPORT_CATEGORIES, SUPPORT_SLA_HOURS } from './support.config.js';
import { breached } from './support.service.js';
import { supportMetricsRepository as repo } from './support-metrics.repository.js';

type Cohort = Awaited<ReturnType<typeof repo.cohort>>;

async function totals(w: Window) {
  const [cohort, resolved, csat] = await Promise.all([repo.cohort(w), repo.resolvedIn(w), repo.csatIn(w)]);
  const everResolved = cohort.filter((t) => t.resolvedAt || t.reopenedCount > 0);
  return {
    opened: cohort.length,
    resolved,
    slaBreachedPct: pct(cohort.filter((t) => breached(t)).length, cohort.length),
    reopenRatePct: pct(everResolved.filter((t) => t.reopenedCount > 0).length, everResolved.length),
    csatAverage: csat._avg.csatRating === null ? null : Math.round(csat._avg.csatRating * 100) / 100,
    csatResponses: csat._count.csatRating,
    contactFormSharePct: pct(cohort.filter((t) => t.source === 'CONTACT_FORM').length, cohort.length),
  };
}

const toHours = (r: { n: bigint; avg: number | null; p50: number | null; p90: number | null } | undefined) => {
  const r1 = (v: unknown) => (v == null ? null : Math.round(Number(v) * 10) / 10);
  return { n: toDistribution(r).n, avg: r1(r?.avg), p50: r1(r?.p50), p90: r1(r?.p90) };
};

/** Per-group volume, breaches, median first response and satisfaction. */
function groupStats<K extends string>(rows: Cohort, key: (t: Cohort[number]) => K) {
  const groups = new Map<K, Cohort>();
  for (const t of rows) groups.set(key(t), [...(groups.get(key(t)) ?? []), t]);
  return [...groups.entries()].map(([k, ts]) => {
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
}

const BACKLOG_BUCKETS = [
  ['lt_1d', 'Under 1 day', 0, 1],
  ['d1_3', '1–3 days', 1, 3],
  ['d3_7', '3–7 days', 3, 7],
  ['d7_14', '7–14 days', 7, 14],
  ['gt_14d', 'Over 14 days', 14, Infinity],
] as const;

async function compute(r: ResolvedRange) {
  const [cur, prev, first, resolution, series, cohort, openNow, csatDist] = await Promise.all([
    totals(r),
    r.previous ? totals(r.previous) : Promise.resolve(null),
    repo.hoursTo(r, 'firstResponseAt'),
    repo.hoursTo(r, 'resolvedAt'),
    repo.series(r, r.groupBy),
    repo.cohort(r),
    repo.openNow(),
    repo.csatDistribution(r),
  ]);
  const agentIds = [...new Set(cohort.map((t) => t.assignedToId).filter((x): x is string => !!x))];
  const agents = new Map((await repo.agentNames(agentIds)).map((u) => [u.id, `${u.firstName} ${u.lastName}`]));
  const now = Date.now();
  const ageDays = (t: { createdAt: Date }) => (now - t.createdAt.getTime()) / 86400_000;
  const byBucket = new Map(series.map((s) => [s.bucket, s]));
  return {
    totals: compare(cur, prev),
    firstResponseHours: toHours(first[0]),
    resolutionHours: toHours(resolution[0]),
    targets: { ...SUPPORT_SLA_HOURS } as Record<string, { firstResponse: number; resolution: number }>,
    series: r.buckets.map((b) => ({ bucket: b, opened: num(byBucket.get(b)?.opened), resolved: num(byBucket.get(b)?.resolved) })),
    byCategory: groupStats(cohort, (t) => t.category).map((g) => ({ ...g, label: SUPPORT_CATEGORIES[g.key].label })).sort((a, b) => b.opened - a.opened),
    byAgent: groupStats(cohort, (t) => t.assignedToId ?? 'unassigned').map((g) => ({ ...g, name: g.key === 'unassigned' ? 'Unassigned' : (agents.get(g.key) ?? 'Former agent') })).sort((a, b) => b.opened - a.opened),
    backlog: {
      open: openNow.length,
      waitingOnRequester: openNow.filter((t) => t.status === 'WAITING_ON_USER').length,
      urgent: openNow.filter((t) => t.priority === 'URGENT').length,
      buckets: BACKLOG_BUCKETS.map(([key, label, lo, hi]) => ({ key, label, count: openNow.filter((t) => ageDays(t) >= lo && ageDays(t) < hi).length })),
    },
    csatDistribution: [1, 2, 3, 4, 5].map((n) => ({ rating: n, count: csatDist.find((c) => c.csatRating === n)?._count ?? 0 })),
  };
}

/** Support desk performance on the analytics period engine (Lagos time, compare with the previous period or year). */
export const supportMetricsService = {
  async metrics(q: RangeQuery) {
    const r = resolveRange(q);
    const data = await cached(`support:${q.period}:${q.from ?? ''}:${q.to ?? ''}:${q.compare}:${q.groupBy}`, () => compute(r));
    return { range: toRangeDto(r), ...data };
  },
};
