import { Router } from 'express';
import { z } from 'zod';
import { defineRoute } from '../../core/http/define-route.js';
import { audit } from '../audit/audit.service.js';
import * as A from './analytics.service.js';
import { distributionDto, metricDto, cached } from './analytics.metrics.js';
import { rangeDto, rangeQuery, resolveRange, toRangeDto, type RangeQuery } from './analytics.range.js';

/**
 * Platform analytics for administrators: aggregates only, never clinical content. One period engine
 * (period, compare, groupBy, Africa/Lagos time) drives every section, so all screens agree.
 */
export const analyticsRouter = Router();
const M = '/admin';
const base = { tags: ['Admin analytics'], admin: true as const, permissions: ['admin:stats:read' as const] };

const levelEnum = z.enum(['RED', 'ORANGE', 'YELLOW', 'GREEN']);
const bucketRow = <T extends z.ZodRawShape>(shape: T) => z.object({ bucket: z.string(), ...shape });
const key = (section: string, q: RangeQuery) => `${section}:${q.period}:${q.from ?? ''}:${q.to ?? ''}:${q.compare}:${q.groupBy}`;

/** Resolve the range, compute (through the short cache), and wrap with the resolved range. */
async function section<T>(name: string, q: RangeQuery, fn: (r: ReturnType<typeof resolveRange>) => Promise<T>) {
  const r = resolveRange(q);
  const data = await cached(key(name, q), () => fn(r));
  return { range: toRangeDto(r), ...data };
}

const overviewDto = z.object({
  range: rangeDto,
  kpis: z.object({
    newPatients: metricDto,
    activePatients: metricDto,
    consultations: metricDto,
    emergencies: metricDto,
    reachedDoctor: metricDto,
    reachedDoctorPct: metricDto,
    aiResolvedPct: metricDto,
    prescriptions: metricDto,
    appointments: metricDto,
    revenueKobo: metricDto,
    doctorsVerified: metricDto,
    hospitalsVerified: metricDto,
  }),
  series: z.array(bucketRow({ consultations: z.number(), emergencies: z.number(), withDoctor: z.number(), revenueKobo: z.number() })),
});
defineRoute(analyticsRouter, M, {
  ...base,
  method: 'get',
  path: '/analytics/overview',
  summary: 'Headline KPIs with comparison and a time series',
  query: rangeQuery,
  response: overviewDto,
  handler: ({ query }) => section('overview', query, A.overview),
});

defineRoute(analyticsRouter, M, {
  ...base,
  method: 'get',
  path: '/analytics/clinical',
  summary: 'Triage mix, red flags, languages, channels and a weekday × hour demand heatmap',
  query: rangeQuery,
  response: z.object({
    range: rangeDto,
    triageMix: z.record(z.string(), metricDto),
    triageOverTime: z.array(bucketRow({ RED: z.number(), ORANGE: z.number(), YELLOW: z.number(), GREEN: z.number() })),
    handoffRatePct: z.number().nullable(),
    topRedFlags: z.array(z.object({ flag: z.string(), consultations: z.number() })),
    languages: z.array(z.object({ language: z.string(), consultations: z.number() })),
    channels: z.array(z.object({ channel: z.string(), consultations: z.number() })),
    demandHeatmap: z.array(z.array(z.number())),
  }),
  handler: ({ query }) => section('clinical', query, A.clinical),
});

const levelStats = z.object({ slaMinutes: z.number(), timeToAcceptSeconds: distributionDto, slaMetPct: z.number().nullable(), escalatedPct: z.number().nullable(), handoffs: z.number(), unanswered: z.number() });
defineRoute(analyticsRouter, M, {
  ...base,
  method: 'get',
  path: '/analytics/operations',
  summary: 'Doctor response times (p50/p90), SLA compliance and escalation by triage level, plus the live queue',
  query: rangeQuery,
  response: z.object({
    range: rangeDto,
    overall: z.object({ timeToAccept: z.object({ p50: metricDto, p90: metricDto, n: z.number() }), slaMetPct: metricDto, escalatedPct: metricDto, handoffs: metricDto }),
    byLevel: z.object({ RED: levelStats, ORANGE: levelStats, YELLOW: levelStats, GREEN: levelStats }),
    live: z.object({
      waiting: z.array(z.object({ level: levelEnum, waiting: z.number(), overdue: z.number() })),
      oldestWaitingMinutes: z.number().nullable(),
      doctorsOnDuty: z.number(),
      verifiedDoctors: z.number(),
    }),
  }),
  handler: ({ query }) => section('operations', query, A.operations),
});

const funnelDto = z.object({
  range: rangeDto,
  steps: z.array(z.object({ key: z.string(), label: z.string(), count: metricDto, fromPreviousStepPct: z.number().nullable(), fromStartPct: z.number().nullable() })),
});
defineRoute(analyticsRouter, M, {
  ...base,
  method: 'get',
  path: '/analytics/funnel',
  summary: 'Patient journey funnel for the cohort that signed up in the period',
  query: rangeQuery,
  response: funnelDto,
  handler: ({ query }) => section('funnel', query, A.funnel),
});

const geoRow = z.object({ state: z.string(), patients: z.number(), consultations: z.number(), emergencies: z.number(), hospitals: z.number(), doctorsOnDuty: z.number(), loadPerDoctor: z.number().nullable() });
defineRoute(analyticsRouter, M, {
  ...base,
  method: 'get',
  path: '/analytics/geography',
  summary: 'Demand and supply by state: patients, consultations, hospitals and on-duty doctors',
  query: rangeQuery,
  response: z.object({ range: rangeDto, rows: z.array(geoRow) }),
  handler: ({ query }) => section('geography', query, A.geography),
});

const hospitalRow = z.object({ id: z.string(), name: z.string(), state: z.string().nullable(), cases: z.number(), emergencies: z.number(), accepted: z.number(), medianSecondsToAccept: z.number().nullable(), slaMetPct: z.number().nullable(), revenueKobo: z.number() });
const doctorRow = z.object({ id: z.string(), name: z.string(), casesAccepted: z.number(), medianSecondsToAccept: z.number().nullable(), slaMetPct: z.number().nullable(), prescriptions: z.number() });
defineRoute(analyticsRouter, M, {
  ...base,
  method: 'get',
  path: '/analytics/leaderboards',
  summary: 'Hospital and doctor performance tables',
  query: rangeQuery,
  response: z.object({ range: rangeDto, hospitals: z.array(hospitalRow), doctors: z.array(doctorRow) }),
  handler: ({ query }) => section('leaderboards', query, A.leaderboards),
});

defineRoute(analyticsRouter, M, {
  ...base,
  method: 'get',
  path: '/analytics/revenue',
  summary: 'Consultation fees collected, failures and emergency waivers',
  query: rangeQuery,
  response: z.object({
    range: rangeDto,
    totals: z.object({ revenueKobo: metricDto, payments: metricDto, averageFeeKobo: metricDto, failed: metricDto, failureRatePct: metricDto, emergenciesWaived: metricDto }),
    series: z.array(bucketRow({ revenueKobo: z.number(), payments: z.number() })),
  }),
  handler: ({ query }) => section('revenue', query, A.revenue),
});

// ─── CSV export ────────────────────────────────────────────────────────────

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  // Neutralise spreadsheet formula injection, then quote.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
function toCsv(rows: Record<string, unknown>[]) {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]!);
  return [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n');
}

const TABLES = ['timeseries', 'funnel', 'geography', 'hospitals', 'doctors', 'revenue'] as const;
defineRoute(analyticsRouter, M, {
  ...base,
  method: 'get',
  path: '/analytics/export',
  summary: 'Download one analytics table as CSV (the export is audited)',
  query: rangeQuery.extend({ table: z.enum(TABLES) }),
  handler: async ({ query, req, res }) => {
    const r = resolveRange(query);
    let rows: Record<string, unknown>[];
    switch (query.table) {
      case 'timeseries': rows = (await A.overview(r)).series; break;
      case 'revenue': rows = (await A.revenue(r)).series; break;
      case 'funnel': rows = (await A.funnel(r)).steps.map((s) => ({ step: s.label, count: s.count.current, previous: s.count.previous, from_previous_step_pct: s.fromPreviousStepPct, from_start_pct: s.fromStartPct })); break;
      case 'geography': rows = (await A.geography(r)).rows; break;
      case 'hospitals': rows = (await A.leaderboards(r)).hospitals; break;
      case 'doctors': rows = (await A.leaderboards(r)).doctors; break;
    }
    await audit(req, { action: 'admin.analytics.export', resourceType: 'analytics', metadata: { table: query.table, from: r.fromDate, to: r.toDate, rows: rows.length } });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="smartdoc-${query.table}-${r.fromDate}-to-${r.toDate}.csv"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(toCsv(rows));
  },
});

// ─── Needs attention ───────────────────────────────────────────────────────

const slaFields = { state: z.enum(['ok', 'due_soon', 'breached']), ageHours: z.number(), dueAt: z.string() };
defineRoute(analyticsRouter, M, {
  ...base,
  method: 'get',
  path: '/attention',
  summary: 'Work queue for administrators, oldest first, with ageing badges against the admin SLAs',
  response: z.object({
    hospitalsToVerify: z.array(z.object({ id: z.string(), name: z.string(), location: z.string().nullable(), documents: z.number(), ...slaFields })),
    doctorsToVerify: z.array(z.object({ id: z.string(), name: z.string(), mdcn: z.string(), hospitals: z.array(z.string()), ...slaFields })),
    overdueCases: z.array(z.object({ encounterId: z.string(), title: z.string(), triageLevel: levelEnum, escalations: z.number(), waitingMinutes: z.number() })),
    failedPaymentsLast7Days: z.number(),
    support: z.object({ urgentOpen: z.number(), overdue: z.number(), unassigned: z.number() }),
    sla: z.object({ hospitalReviewHours: z.number(), doctorLicenceReviewHours: z.number(), handoffMinutes: z.record(z.string(), z.number()) }),
  }),
  handler: () => A.attention(),
});
