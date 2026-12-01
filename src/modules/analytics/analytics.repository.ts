import { Prisma, type TriageLevel } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { SLA_MINUTES } from '../triage/triage.model.js';
import { compare, metric, num, pct, toDistribution, type Distribution } from './analytics.metrics.js';
import type { ResolvedRange, Window } from './analytics.range.js';
import { ADMIN_SLA, slaState } from './analytics.sla.js';

/*
 * Reporting queries (the analytics read model). Every function takes a resolved Lagos-time window and returns a
 * report section. Counts use Prisma; bucketing, distributions and joins use parameterised SQL (Prisma.sql, never
 * string-built from input). Timestamps are stored in UTC, so `+ interval '1 hour'` converts to Lagos time (UTC+1, no DST).
 */

const LEVELS: TriageLevel[] = ['RED', 'ORANGE', 'YELLOW', 'GREEN'];
const between = (w: Window) => ({ gte: w.from, lt: w.toExclusive });
const lagos = (col: Prisma.Sql) => Prisma.sql`(${col} + interval '1 hour')`;
const bucket = (unit: string, col: Prisma.Sql) => Prisma.sql`to_char(date_trunc(${unit}, ${lagos(col)}), 'YYYY-MM-DD')`;

/** Zero-fill a sparse series onto the range's buckets. */
function series<T extends string>(r: ResolvedRange, rows: { bucket: string }[], fields: T[]) {
  const byKey = new Map(rows.map((x) => [x.bucket, x as unknown as Record<string, unknown>]));
  return r.buckets.map((b) => {
    const row = byKey.get(b);
    const out: Record<string, number | string> = { bucket: b };
    for (const f of fields) out[f] = num(row?.[f]);
    return out as { bucket: string } & Record<T, number>;
  });
}

// ─── Overview ──────────────────────────────────────────────────────────────

async function kpis(w: Window) {
  const [newPatients, active, consultations, emergencies, withDoctor, closed, closedAiOnly, prescriptions, appointments, revenue, doctorsVerified, hospitalsVerified] = await Promise.all([
    prisma.user.count({ where: { role: 'PATIENT', createdAt: between(w) } }),
    prisma.encounter.groupBy({ by: ['patientId'], where: { createdAt: between(w) } }).then((g) => g.length),
    prisma.encounter.count({ where: { createdAt: between(w) } }),
    prisma.encounter.count({ where: { createdAt: between(w), triageLevel: 'RED' } }),
    prisma.encounter.count({ where: { createdAt: between(w), doctorId: { not: null } } }),
    prisma.encounter.count({ where: { createdAt: between(w), status: 'CLOSED' } }),
    prisma.encounter.count({ where: { createdAt: between(w), status: 'CLOSED', doctorId: null } }),
    prisma.prescription.count({ where: { issuedAt: between(w) } }),
    prisma.appointment.count({ where: { createdAt: between(w) } }),
    prisma.payment.aggregate({ where: { status: 'SUCCESS', paidAt: between(w) }, _sum: { amountKobo: true } }),
    prisma.doctorProfile.count({ where: { verificationStatus: 'VERIFIED', verifiedAt: between(w) } }),
    prisma.hospital.count({ where: { verificationStatus: 'VERIFIED', verifiedAt: between(w) } }),
  ]);
  return {
    newPatients,
    activePatients: active,
    consultations,
    emergencies,
    reachedDoctor: withDoctor,
    reachedDoctorPct: pct(withDoctor, consultations),
    aiResolvedPct: pct(closedAiOnly, closed),
    prescriptions,
    appointments,
    revenueKobo: num(revenue._sum.amountKobo),
    doctorsVerified,
    hospitalsVerified,
  };
}

export async function overview(r: ResolvedRange) {
  const [cur, prev, enc, pay] = await Promise.all([
    kpis(r),
    r.previous ? kpis(r.previous) : Promise.resolve(null),
    prisma.$queryRaw<{ bucket: string; consultations: bigint; emergencies: bigint; withDoctor: bigint }[]>(Prisma.sql`
      SELECT ${bucket(r.groupBy, Prisma.sql`"createdAt"`)} AS bucket,
             COUNT(*) AS consultations,
             COUNT(*) FILTER (WHERE "triageLevel" = 'RED') AS emergencies,
             COUNT(*) FILTER (WHERE "doctorId" IS NOT NULL) AS "withDoctor"
      FROM "Encounter" WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.toExclusive} GROUP BY 1`),
    prisma.$queryRaw<{ bucket: string; revenueKobo: bigint }[]>(Prisma.sql`
      SELECT ${bucket(r.groupBy, Prisma.sql`"paidAt"`)} AS bucket, COALESCE(SUM("amountKobo"), 0) AS "revenueKobo"
      FROM "Payment" WHERE status = 'SUCCESS' AND "paidAt" >= ${r.from} AND "paidAt" < ${r.toExclusive} GROUP BY 1`),
  ]);
  const encSeries = series(r, enc, ['consultations', 'emergencies', 'withDoctor']);
  const paySeries = new Map(series(r, pay, ['revenueKobo']).map((x) => [x.bucket, x.revenueKobo]));
  return { kpis: compare(cur, prev), series: encSeries.map((x) => ({ ...x, revenueKobo: paySeries.get(x.bucket) ?? 0 })) };
}

// ─── Clinical ──────────────────────────────────────────────────────────────

async function triageMix(w: Window) {
  const g = await prisma.encounter.groupBy({ by: ['triageLevel'], where: { createdAt: between(w) }, _count: true });
  const out: Record<string, number> = { RED: 0, ORANGE: 0, YELLOW: 0, GREEN: 0, UNTRIAGED: 0 };
  for (const x of g) out[x.triageLevel ?? 'UNTRIAGED'] = x._count;
  return out;
}

export async function clinical(r: ResolvedRange) {
  const [mix, prevMix, over, flags, languages, channels, heat, handedOff, total] = await Promise.all([
    triageMix(r),
    r.previous ? triageMix(r.previous) : Promise.resolve(null),
    prisma.$queryRaw<{ bucket: string; RED: bigint; ORANGE: bigint; YELLOW: bigint; GREEN: bigint }[]>(Prisma.sql`
      SELECT ${bucket(r.groupBy, Prisma.sql`"createdAt"`)} AS bucket,
        COUNT(*) FILTER (WHERE "triageLevel" = 'RED') AS "RED", COUNT(*) FILTER (WHERE "triageLevel" = 'ORANGE') AS "ORANGE",
        COUNT(*) FILTER (WHERE "triageLevel" = 'YELLOW') AS "YELLOW", COUNT(*) FILTER (WHERE "triageLevel" = 'GREEN') AS "GREEN"
      FROM "Encounter" WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.toExclusive} GROUP BY 1`),
    prisma.$queryRaw<{ flag: string; consultations: bigint }[]>(Prisma.sql`
      SELECT flag, COUNT(DISTINCT t."encounterId") AS consultations
      FROM "TriageAssessment" t, unnest(t."redFlags") AS flag
      WHERE t."createdAt" >= ${r.from} AND t."createdAt" < ${r.toExclusive}
      GROUP BY flag ORDER BY 2 DESC LIMIT 10`),
    prisma.encounter.groupBy({ by: ['language'], where: { createdAt: between(r) }, _count: true }),
    prisma.encounter.groupBy({ by: ['channel'], where: { createdAt: between(r) }, _count: true }),
    prisma.$queryRaw<{ dow: number; hour: number; n: bigint }[]>(Prisma.sql`
      SELECT EXTRACT(ISODOW FROM ${lagos(Prisma.sql`"createdAt"`)})::int AS dow, EXTRACT(HOUR FROM ${lagos(Prisma.sql`"createdAt"`)})::int AS hour, COUNT(*) AS n
      FROM "Encounter" WHERE "createdAt" >= ${r.from} AND "createdAt" < ${r.toExclusive} GROUP BY 1, 2`),
    prisma.encounter.count({ where: { createdAt: between(r), handoffs: { some: {} } } }),
    prisma.encounter.count({ where: { createdAt: between(r) } }),
  ]);
  const heatmap = Array.from({ length: 7 }, (_, d) => Array.from({ length: 24 }, (_, h) => num(heat.find((x) => x.dow === d + 1 && x.hour === h)?.n)));
  return {
    triageMix: Object.fromEntries(Object.keys(mix).map((k) => [k, metric(mix[k]!, prevMix ? prevMix[k] : undefined, 0)])),
    triageOverTime: series(r, over, ['RED', 'ORANGE', 'YELLOW', 'GREEN']),
    handoffRatePct: pct(handedOff, total),
    topRedFlags: flags.map((f) => ({ flag: f.flag, consultations: num(f.consultations) })),
    languages: languages.map((l) => ({ language: l.language, consultations: l._count })).sort((a, b) => b.consultations - a.consultations),
    channels: channels.map((c) => ({ channel: c.channel, consultations: c._count })),
    /** [Monday..Sunday][0..23 h] consultations started, Lagos time */
    demandHeatmap: heatmap,
  };
}

// ─── Operations & response times ───────────────────────────────────────────

const slaMinutesSql = Prisma.sql`CASE h."triageLevel" WHEN 'RED' THEN ${SLA_MINUTES.RED} WHEN 'ORANGE' THEN ${SLA_MINUTES.ORANGE} WHEN 'YELLOW' THEN ${SLA_MINUTES.YELLOW} ELSE ${SLA_MINUTES.GREEN} END`;

async function acceptStats(w: Window) {
  const rows = await prisma.$queryRaw<{ g: number; level: string | null; n: bigint; avg: number | null; p50: number | null; p90: number | null; within: bigint; handoffs: bigint; escalated: bigint; unanswered: bigint }[]>(Prisma.sql`
    SELECT GROUPING(h."triageLevel") AS g, h."triageLevel"::text AS level,
      COUNT(h."acceptedAt") AS n,
      AVG(EXTRACT(EPOCH FROM h."acceptedAt" - h."createdAt")) AS avg,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM h."acceptedAt" - h."createdAt")) AS p50,
      percentile_cont(0.9) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM h."acceptedAt" - h."createdAt")) AS p90,
      COUNT(*) FILTER (WHERE h."acceptedAt" IS NOT NULL AND h."acceptedAt" - h."createdAt" <= make_interval(mins => (${slaMinutesSql})::int)) AS within,
      COUNT(*) AS handoffs,
      COUNT(*) FILTER (WHERE h."escalationCount" > 0) AS escalated,
      COUNT(*) FILTER (WHERE h."acceptedAt" IS NULL AND h.status IN ('CANCELLED')) AS unanswered
    FROM "Handoff" h WHERE h."createdAt" >= ${w.from} AND h."createdAt" < ${w.toExclusive}
    GROUP BY ROLLUP (h."triageLevel")`);
  // ROLLUP adds a grand-total row (GROUPING = 1) alongside one row per level.
  const pick = (level: string | null) => rows.find((x) => (level === null ? Number(x.g) === 1 : Number(x.g) === 0 && x.level === level));
  const shape = (x: (typeof rows)[number] | undefined) => ({
    timeToAcceptSeconds: toDistribution(x),
    slaMetPct: pct(num(x?.within), num(x?.handoffs)),
    escalatedPct: pct(num(x?.escalated), num(x?.handoffs)),
    handoffs: num(x?.handoffs),
    unanswered: num(x?.unanswered),
  });
  return { overall: shape(pick(null)), byLevel: Object.fromEntries(LEVELS.map((l) => [l, { slaMinutes: SLA_MINUTES[l], ...shape(pick(l)) }])) as Record<TriageLevel, { slaMinutes: number } & ReturnType<typeof shape>> };
}

export async function operations(r: ResolvedRange) {
  const now = new Date();
  const [cur, prev, waiting, onDuty, verifiedDoctors] = await Promise.all([
    acceptStats(r),
    r.previous ? acceptStats(r.previous) : Promise.resolve(null),
    prisma.handoff.findMany({ where: { status: { in: ['PENDING', 'ESCALATED'] } }, select: { triageLevel: true, createdAt: true, slaDeadline: true } }),
    prisma.doctorProfile.count({ where: { onDuty: true, verificationStatus: 'VERIFIED', user: { status: 'ACTIVE' } } }),
    prisma.doctorProfile.count({ where: { verificationStatus: 'VERIFIED', user: { status: 'ACTIVE' } } }),
  ]);
  const d = (a: Distribution, b?: Distribution) => ({ p50: metric(a.p50, b ? b.p50 : undefined, 0), p90: metric(a.p90, b ? b.p90 : undefined, 0), n: a.n });
  return {
    overall: {
      timeToAccept: d(cur.overall.timeToAcceptSeconds, prev?.overall.timeToAcceptSeconds),
      slaMetPct: metric(cur.overall.slaMetPct, prev ? prev.overall.slaMetPct : undefined, 1),
      escalatedPct: metric(cur.overall.escalatedPct, prev ? prev.overall.escalatedPct : undefined, 1),
      handoffs: metric(cur.overall.handoffs, prev ? prev.overall.handoffs : undefined, 0),
    },
    byLevel: cur.byLevel,
    live: {
      waiting: LEVELS.map((l) => ({ level: l, waiting: waiting.filter((x) => x.triageLevel === l).length, overdue: waiting.filter((x) => x.triageLevel === l && x.slaDeadline < now).length })),
      oldestWaitingMinutes: waiting.length ? Math.round((now.getTime() - Math.min(...waiting.map((x) => x.createdAt.getTime()))) / 60_000) : null,
      doctorsOnDuty: onDuty,
      verifiedDoctors,
    },
  };
}

// ─── Patient funnel (cohort: patients who registered in the period) ────────

async function funnelCounts(w: Window) {
  const cohort = { role: 'PATIENT' as const, createdAt: between(w) };
  const [registered, verified, started, reachedDoctor, paidOrWaived, completed] = await Promise.all([
    prisma.user.count({ where: cohort }),
    prisma.user.count({ where: { ...cohort, emailVerifiedAt: { not: null } } }),
    prisma.user.count({ where: { ...cohort, patientEncounters: { some: {} } } }),
    prisma.user.count({ where: { ...cohort, patientEncounters: { some: { doctorId: { not: null } } } } }),
    prisma.user.count({ where: { ...cohort, payments: { some: { status: { in: ['SUCCESS', 'WAIVED'] } } } } }),
    prisma.user.count({ where: { ...cohort, patientEncounters: { some: { doctorId: { not: null }, status: 'CLOSED' } } } }),
  ]);
  return { registered, verified, started, reachedDoctor, paidOrWaived, completed };
}

export async function funnel(r: ResolvedRange) {
  const [cur, prev] = await Promise.all([funnelCounts(r), r.previous ? funnelCounts(r.previous) : Promise.resolve(null)]);
  const steps = [
    ['registered', 'Signed up'],
    ['verified', 'Verified email'],
    ['started', 'Started a health check'],
    ['reachedDoctor', 'Reached a doctor'],
    ['paidOrWaived', 'Paid (or emergency, waived)'],
    ['completed', 'Completed a doctor consultation'],
  ] as const;
  return {
    steps: steps.map(([key, label], i) => {
      const prevStep = i === 0 ? cur[key] : cur[steps[i - 1]![0]];
      return {
        key,
        label,
        count: metric(cur[key], prev ? prev[key] : undefined, 0),
        fromPreviousStepPct: pct(cur[key], prevStep),
        fromStartPct: pct(cur[key], cur.registered),
      };
    }),
  };
}

// ─── Geography ─────────────────────────────────────────────────────────────

export async function geography(r: ResolvedRange) {
  const [patients, hospitals, doctors] = await Promise.all([
    prisma.$queryRaw<{ state: string | null; patients: bigint; consultations: bigint; emergencies: bigint }[]>(Prisma.sql`
      SELECT COALESCE(NULLIF(TRIM(p.state), ''), 'Unknown') AS state, COUNT(DISTINCT p."userId") AS patients,
        COUNT(e.id) AS consultations, COUNT(e.id) FILTER (WHERE e."triageLevel" = 'RED') AS emergencies
      FROM "PatientProfile" p
      LEFT JOIN "Encounter" e ON e."patientId" = p."userId" AND e."createdAt" >= ${r.from} AND e."createdAt" < ${r.toExclusive}
      GROUP BY 1`),
    prisma.$queryRaw<{ state: string | null; hospitals: bigint }[]>(Prisma.sql`
      SELECT COALESCE(NULLIF(TRIM(state), ''), 'Unknown') AS state, COUNT(*) AS hospitals FROM "Hospital" WHERE "verificationStatus" = 'VERIFIED' GROUP BY 1`),
    prisma.$queryRaw<{ state: string | null; onDuty: bigint }[]>(Prisma.sql`
      SELECT COALESCE(NULLIF(TRIM(h.state), ''), 'Unknown') AS state, COUNT(DISTINCT d."userId") AS "onDuty"
      FROM "DoctorProfile" d JOIN "HospitalMembership" m ON m."userId" = d."userId" AND m.active AND m.role = 'DOCTOR'
      JOIN "Hospital" h ON h.id = m."hospitalId" WHERE d."onDuty" AND d."verificationStatus" = 'VERIFIED' GROUP BY 1`),
  ]);
  const states = new Set([...patients, ...hospitals, ...doctors].map((x) => x.state ?? 'Unknown'));
  return {
    rows: [...states]
      .map((state) => {
        const p = patients.find((x) => x.state === state);
        const consultations = num(p?.consultations);
        const onDuty = num(doctors.find((x) => x.state === state)?.onDuty);
        return {
          state,
          patients: num(p?.patients),
          consultations,
          emergencies: num(p?.emergencies),
          hospitals: num(hospitals.find((x) => x.state === state)?.hospitals),
          doctorsOnDuty: onDuty,
          /** Consultations per on-duty doctor: where to recruit next */
          loadPerDoctor: onDuty ? Math.round((consultations / onDuty) * 10) / 10 : null,
        };
      })
      .sort((a, b) => b.consultations - a.consultations || b.patients - a.patients),
  };
}

// ─── Leaderboards ──────────────────────────────────────────────────────────

export async function leaderboards(r: ResolvedRange) {
  const [hosp, hospRevenue, docs, docRx] = await Promise.all([
    prisma.$queryRaw<{ id: string; name: string; state: string | null; cases: bigint; emergencies: bigint; accepted: bigint; p50: number | null; within: bigint; handoffs: bigint }[]>(Prisma.sql`
      SELECT ho.id, ho.name, ho.state, COUNT(DISTINCT e.id) AS cases,
        COUNT(DISTINCT e.id) FILTER (WHERE e."triageLevel" = 'RED') AS emergencies,
        COUNT(h."acceptedAt") AS accepted,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM h."acceptedAt" - h."createdAt")) AS p50,
        COUNT(*) FILTER (WHERE h."acceptedAt" IS NOT NULL AND h."acceptedAt" - h."createdAt" <= make_interval(mins => (${slaMinutesSql})::int)) AS within,
        COUNT(h.id) AS handoffs
      FROM "Encounter" e JOIN "Hospital" ho ON ho.id = e."hospitalId"
      LEFT JOIN "Handoff" h ON h."encounterId" = e.id
      WHERE e."createdAt" >= ${r.from} AND e."createdAt" < ${r.toExclusive}
      GROUP BY ho.id, ho.name, ho.state ORDER BY cases DESC LIMIT 50`),
    prisma.$queryRaw<{ id: string; revenueKobo: bigint }[]>(Prisma.sql`
      SELECT e."hospitalId" AS id, COALESCE(SUM(p."amountKobo"), 0) AS "revenueKobo"
      FROM "Payment" p JOIN "Encounter" e ON e.id = p."encounterId"
      WHERE p.status = 'SUCCESS' AND p."paidAt" >= ${r.from} AND p."paidAt" < ${r.toExclusive} AND e."hospitalId" IS NOT NULL GROUP BY 1`),
    prisma.$queryRaw<{ id: string; firstName: string; lastName: string; accepted: bigint; p50: number | null; within: bigint }[]>(Prisma.sql`
      SELECT u.id, u."firstName", u."lastName", COUNT(*) AS accepted,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM h."acceptedAt" - h."createdAt")) AS p50,
        COUNT(*) FILTER (WHERE h."acceptedAt" - h."createdAt" <= make_interval(mins => (${slaMinutesSql})::int)) AS within
      FROM "Handoff" h JOIN "User" u ON u.id = h."acceptedById"
      WHERE h."acceptedAt" >= ${r.from} AND h."acceptedAt" < ${r.toExclusive}
      GROUP BY u.id, u."firstName", u."lastName" ORDER BY accepted DESC LIMIT 50`),
    prisma.prescription.groupBy({ by: ['doctorId'], where: { issuedAt: between(r) }, _count: true }),
  ]);
  return {
    hospitals: hosp.map((h) => ({
      id: h.id,
      name: h.name,
      state: h.state,
      cases: num(h.cases),
      emergencies: num(h.emergencies),
      accepted: num(h.accepted),
      medianSecondsToAccept: h.p50 === null ? null : Math.round(h.p50),
      slaMetPct: pct(num(h.within), num(h.handoffs)),
      revenueKobo: num(hospRevenue.find((x) => x.id === h.id)?.revenueKobo),
    })),
    doctors: docs.map((d) => ({
      id: d.id,
      name: `Dr ${d.firstName} ${d.lastName}`,
      casesAccepted: num(d.accepted),
      medianSecondsToAccept: d.p50 === null ? null : Math.round(d.p50),
      slaMetPct: pct(num(d.within), num(d.accepted)),
      prescriptions: docRx.find((x) => x.doctorId === d.id)?._count ?? 0,
    })),
  };
}

// ─── Revenue ───────────────────────────────────────────────────────────────

async function revenueTotals(w: Window) {
  const [success, failed, waived] = await Promise.all([
    prisma.payment.aggregate({ where: { status: 'SUCCESS', paidAt: between(w) }, _sum: { amountKobo: true }, _count: true, _avg: { amountKobo: true } }),
    prisma.payment.count({ where: { status: 'FAILED', createdAt: between(w) } }),
    prisma.payment.count({ where: { status: 'WAIVED', createdAt: between(w) } }),
  ]);
  return {
    revenueKobo: num(success._sum.amountKobo),
    payments: success._count,
    averageFeeKobo: success._avg.amountKobo === null ? null : Math.round(success._avg.amountKobo),
    failed,
    failureRatePct: pct(failed, failed + success._count),
    emergenciesWaived: waived,
  };
}

export async function revenue(r: ResolvedRange) {
  const [cur, prev, rows] = await Promise.all([
    revenueTotals(r),
    r.previous ? revenueTotals(r.previous) : Promise.resolve(null),
    prisma.$queryRaw<{ bucket: string; revenueKobo: bigint; payments: bigint }[]>(Prisma.sql`
      SELECT ${bucket(r.groupBy, Prisma.sql`"paidAt"`)} AS bucket, COALESCE(SUM("amountKobo"), 0) AS "revenueKobo", COUNT(*) AS payments
      FROM "Payment" WHERE status = 'SUCCESS' AND "paidAt" >= ${r.from} AND "paidAt" < ${r.toExclusive} GROUP BY 1`),
  ]);
  return { totals: compare(cur, prev), series: series(r, rows, ['revenueKobo', 'payments']) };
}

// ─── Needs attention (live queue with ageing badges) ───────────────────────

export async function attention() {
  const [hospitals, doctors, overdue, failed] = await Promise.all([
    prisma.hospital.findMany({ where: { verificationStatus: 'PENDING' }, orderBy: { createdAt: 'asc' }, take: 50, select: { id: true, name: true, state: true, createdAt: true, _count: { select: { documents: true } } } }),
    prisma.doctorProfile.findMany({ where: { verificationStatus: 'PENDING', user: { status: 'ACTIVE' } }, orderBy: { createdAt: 'asc' }, take: 50, include: { user: { select: { firstName: true, lastName: true, memberships: { where: { endedAt: null }, select: { hospital: { select: { name: true } } } } } } } }),
    prisma.handoff.findMany({ where: { status: { in: ['PENDING', 'ESCALATED'] }, slaDeadline: { lt: new Date() } }, orderBy: { createdAt: 'asc' }, take: 50, include: { encounter: { select: { id: true, title: true } } } }),
    prisma.payment.count({ where: { status: 'FAILED', createdAt: { gte: new Date(Date.now() - 7 * 86400_000) } } }),
  ]);
  return {
    hospitalsToVerify: hospitals.map((h) => ({ id: h.id, name: h.name, location: h.state, documents: h._count.documents, ...slaState(h.createdAt, ADMIN_SLA.hospitalReviewHours * 3600_000) })),
    doctorsToVerify: doctors.map((d) => ({ id: d.userId, name: `Dr ${d.user.firstName} ${d.user.lastName}`, mdcn: d.mdcnLicenseNumber, hospitals: d.user.memberships.map((m) => m.hospital.name), ...slaState(d.createdAt, ADMIN_SLA.doctorLicenceReviewHours * 3600_000) })),
    overdueCases: overdue.map((h) => ({ encounterId: h.encounter.id, title: h.encounter.title, triageLevel: h.triageLevel, escalations: h.escalationCount, waitingMinutes: Math.round((Date.now() - h.createdAt.getTime()) / 60_000) })),
    failedPaymentsLast7Days: failed,
    support: {
      urgentOpen: await prisma.supportTicket.count({ where: { priority: { in: ['URGENT', 'HIGH'] }, status: { in: ['OPEN', 'IN_PROGRESS'] }, mergedIntoId: null } }),
      overdue: await prisma.supportTicket.count({ where: { escalatedAt: { not: null }, status: { in: ['OPEN', 'IN_PROGRESS'] }, mergedIntoId: null } }),
      unassigned: await prisma.supportTicket.count({ where: { assignedToId: null, status: { in: ['OPEN', 'IN_PROGRESS'] }, mergedIntoId: null } }),
    },
    sla: { hospitalReviewHours: ADMIN_SLA.hospitalReviewHours, doctorLicenceReviewHours: ADMIN_SLA.doctorLicenceReviewHours, handoffMinutes: ADMIN_SLA.handoffMinutes },
  };
}
