import * as reports from '../repositories/analytics.repository.js';
import { cached } from '../utils/metrics.js';
import { resolveRange, toRangeDto, type RangeQuery, type ResolvedRange } from '../utils/date-range.js';
import type { ExportTable } from '../dtos/analytics.dto.js';
import { toCsv } from '../utils/csv.js';
import type { RequestMeta } from '../models/request.model.js';
import { audit } from './audit.service.js';

const cacheKey = (section: string, q: RangeQuery) => `${section}:${q.period}:${q.from ?? ''}:${q.to ?? ''}:${q.compare}:${q.groupBy}`;

/** Resolve the period, compute through the short cache, and attach the resolved range to the result. */
async function section<T>(name: string, q: RangeQuery, fn: (r: ResolvedRange) => Promise<T>) {
  const r = resolveRange(q);
  return { range: toRangeDto(r), ...(await cached(cacheKey(name, q), () => fn(r))) };
}

/** The rows behind each downloadable table. */
async function exportRows(table: ExportTable, r: ResolvedRange): Promise<Record<string, unknown>[]> {
  switch (table) {
    case 'timeseries': return (await reports.overview(r)).series;
    case 'revenue': return (await reports.revenue(r)).series;
    case 'funnel': return (await reports.funnel(r)).steps.map((s) => ({ step: s.label, count: s.count.current, previous: s.count.previous, from_previous_step_pct: s.fromPreviousStepPct, from_start_pct: s.fromStartPct }));
    case 'geography': return (await reports.geography(r)).rows;
    case 'hospitals': return (await reports.leaderboards(r)).hospitals;
    case 'doctors': return (await reports.leaderboards(r)).doctors;
  }
}

/**
 * Platform analytics for administrators: aggregates only, never clinical content. One period engine (period, compare,
 * groupBy, Africa/Lagos time) drives every section, so all screens agree.
 */
export const analyticsService = {
  overview: (q: RangeQuery) => section('overview', q, reports.overview),
  clinical: (q: RangeQuery) => section('clinical', q, reports.clinical),
  operations: (q: RangeQuery) => section('operations', q, reports.operations),
  funnel: (q: RangeQuery) => section('funnel', q, reports.funnel),
  geography: (q: RangeQuery) => section('geography', q, reports.geography),
  leaderboards: (q: RangeQuery) => section('leaderboards', q, reports.leaderboards),
  revenue: (q: RangeQuery) => section('revenue', q, reports.revenue),
  attention: () => reports.attention(),

  /** Any table as CSV. Exports are audited. */
  async exportCsv(meta: RequestMeta, q: RangeQuery & { table: ExportTable }) {
    const r = resolveRange(q);
    const rows = await exportRows(q.table, r);
    await audit(meta, { action: 'admin.analytics.export', resourceType: 'analytics', metadata: { table: q.table, from: r.fromDate, to: r.toDate, rows: rows.length } });
    return { filename: `smartdoc-${q.table}-${r.fromDate}-to-${r.toDate}.csv`, csv: toCsv(rows) };
  },
};
