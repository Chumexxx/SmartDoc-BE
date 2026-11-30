import { z } from 'zod';
import { distributionDto, metricDto } from './analytics.metrics.js';
import { rangeDto, rangeQuery } from './analytics.range.js';

const levelEnum = z.enum(['RED', 'ORANGE', 'YELLOW', 'GREEN']);
const bucketRow = <T extends z.ZodRawShape>(shape: T) => z.object({ bucket: z.string(), ...shape });

export const EXPORT_TABLES = ['timeseries', 'funnel', 'geography', 'hospitals', 'doctors', 'revenue'] as const;
export type ExportTable = (typeof EXPORT_TABLES)[number];

const levelStats = z.object({ slaMinutes: z.number(), timeToAcceptSeconds: distributionDto, slaMetPct: z.number().nullable(), escalatedPct: z.number().nullable(), handoffs: z.number(), unanswered: z.number() });
const geoRow = z.object({ state: z.string(), patients: z.number(), consultations: z.number(), emergencies: z.number(), hospitals: z.number(), doctorsOnDuty: z.number(), loadPerDoctor: z.number().nullable() });
const hospitalRow = z.object({ id: z.string(), name: z.string(), state: z.string().nullable(), cases: z.number(), emergencies: z.number(), accepted: z.number(), medianSecondsToAccept: z.number().nullable(), slaMetPct: z.number().nullable(), revenueKobo: z.number() });
const doctorRow = z.object({ id: z.string(), name: z.string(), casesAccepted: z.number(), medianSecondsToAccept: z.number().nullable(), slaMetPct: z.number().nullable(), prescriptions: z.number() });
const slaFields = { state: z.enum(['ok', 'due_soon', 'breached']), ageHours: z.number(), dueAt: z.string() };

// ─── Contracts ─────────────────────────────────────────────────────────────

export const overviewContract = {
  query: rangeQuery,
  response: z.object({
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
  }),
};

export const clinicalContract = {
  query: rangeQuery,
  response: z.object({
    range: rangeDto,
    triageMix: z.record(z.string(), metricDto),
    triageOverTime: z.array(bucketRow({ RED: z.number(), ORANGE: z.number(), YELLOW: z.number(), GREEN: z.number() })),
    handoffRatePct: z.number().nullable(),
    topRedFlags: z.array(z.object({ flag: z.string(), consultations: z.number() })),
    languages: z.array(z.object({ language: z.string(), consultations: z.number() })),
    channels: z.array(z.object({ channel: z.string(), consultations: z.number() })),
    /** [Monday..Sunday][0..23 h] consultations started, Lagos time */
    demandHeatmap: z.array(z.array(z.number())),
  }),
};

export const operationsContract = {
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
};

export const funnelContract = {
  query: rangeQuery,
  response: z.object({
    range: rangeDto,
    steps: z.array(z.object({ key: z.string(), label: z.string(), count: metricDto, fromPreviousStepPct: z.number().nullable(), fromStartPct: z.number().nullable() })),
  }),
};

export const geographyContract = { query: rangeQuery, response: z.object({ range: rangeDto, rows: z.array(geoRow) }) };

export const leaderboardsContract = { query: rangeQuery, response: z.object({ range: rangeDto, hospitals: z.array(hospitalRow), doctors: z.array(doctorRow) }) };

export const revenueContract = {
  query: rangeQuery,
  response: z.object({
    range: rangeDto,
    totals: z.object({ revenueKobo: metricDto, payments: metricDto, averageFeeKobo: metricDto, failed: metricDto, failureRatePct: metricDto, emergenciesWaived: metricDto }),
    series: z.array(bucketRow({ revenueKobo: z.number(), payments: z.number() })),
  }),
};

export const exportContract = { query: rangeQuery.extend({ table: z.enum(EXPORT_TABLES) }) };

export const attentionContract = {
  response: z.object({
    hospitalsToVerify: z.array(z.object({ id: z.string(), name: z.string(), location: z.string().nullable(), documents: z.number(), ...slaFields })),
    doctorsToVerify: z.array(z.object({ id: z.string(), name: z.string(), mdcn: z.string(), hospitals: z.array(z.string()), ...slaFields })),
    overdueCases: z.array(z.object({ encounterId: z.string(), title: z.string(), triageLevel: levelEnum, escalations: z.number(), waitingMinutes: z.number() })),
    failedPaymentsLast7Days: z.number(),
    support: z.object({ urgentOpen: z.number(), overdue: z.number(), unassigned: z.number() }),
    sla: z.object({ hospitalReviewHours: z.number(), doctorLicenceReviewHours: z.number(), handoffMinutes: z.record(z.string(), z.number()) }),
  }),
};
