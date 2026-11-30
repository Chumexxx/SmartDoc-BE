import type { CtxOf, ResOf } from '../../core/http/define-route.js';
import { sendCsv, toCsv } from '../../core/http/csv.js';
import { audit } from '../audit/audit.service.js';
import * as A from './analytics.service.js';
import { cached } from './analytics.metrics.js';
import { resolveRange, toRangeDto, type RangeQuery, type ResolvedRange } from './analytics.range.js';
import type {
  attentionContract,
  clinicalContract,
  exportContract,
  ExportTable,
  funnelContract,
  geographyContract,
  leaderboardsContract,
  operationsContract,
  overviewContract,
  revenueContract,
} from './analytics.dto.js';

const cacheKey = (section: string, q: RangeQuery) => `${section}:${q.period}:${q.from ?? ''}:${q.to ?? ''}:${q.compare}:${q.groupBy}`;

/** Resolve the period, compute through the short cache, and attach the resolved range to the result. */
async function section<T>(name: string, q: RangeQuery, fn: (r: ResolvedRange) => Promise<T>) {
  const r = resolveRange(q);
  return { range: toRangeDto(r), ...(await cached(cacheKey(name, q), () => fn(r))) };
}

/** The rows behind each downloadable table. */
async function exportRows(table: ExportTable, r: ResolvedRange): Promise<Record<string, unknown>[]> {
  switch (table) {
    case 'timeseries': return (await A.overview(r)).series;
    case 'revenue': return (await A.revenue(r)).series;
    case 'funnel': return (await A.funnel(r)).steps.map((s) => ({ step: s.label, count: s.count.current, previous: s.count.previous, from_previous_step_pct: s.fromPreviousStepPct, from_start_pct: s.fromStartPct }));
    case 'geography': return (await A.geography(r)).rows;
    case 'hospitals': return (await A.leaderboards(r)).hospitals;
    case 'doctors': return (await A.leaderboards(r)).doctors;
  }
}

export const analyticsController = {
  overview: ({ query }: CtxOf<typeof overviewContract>): Promise<ResOf<typeof overviewContract>> => section('overview', query, A.overview),
  clinical: ({ query }: CtxOf<typeof clinicalContract>): Promise<ResOf<typeof clinicalContract>> => section('clinical', query, A.clinical),
  operations: ({ query }: CtxOf<typeof operationsContract>): Promise<ResOf<typeof operationsContract>> => section('operations', query, A.operations),
  funnel: ({ query }: CtxOf<typeof funnelContract>): Promise<ResOf<typeof funnelContract>> => section('funnel', query, A.funnel),
  geography: ({ query }: CtxOf<typeof geographyContract>): Promise<ResOf<typeof geographyContract>> => section('geography', query, A.geography),
  leaderboards: ({ query }: CtxOf<typeof leaderboardsContract>): Promise<ResOf<typeof leaderboardsContract>> => section('leaderboards', query, A.leaderboards),
  revenue: ({ query }: CtxOf<typeof revenueContract>): Promise<ResOf<typeof revenueContract>> => section('revenue', query, A.revenue),

  async export({ query, req, res }: CtxOf<typeof exportContract>) {
    const r = resolveRange(query);
    const rows = await exportRows(query.table, r);
    await audit(req, { action: 'admin.analytics.export', resourceType: 'analytics', metadata: { table: query.table, from: r.fromDate, to: r.toDate, rows: rows.length } });
    sendCsv(res, `smartdoc-${query.table}-${r.fromDate}-to-${r.toDate}.csv`, toCsv(rows));
  },

  attention: (): Promise<ResOf<typeof attentionContract>> => A.attention(),
};
