import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createDoctor, createHospital, createPatient, createPlatformAdmin } from './helpers.js';
import { prisma } from '../src/core/database/prisma.js';
import { resolveRange } from '../src/modules/analytics/analytics.range.js';
import { metric } from '../src/modules/analytics/analytics.metrics.js';
import { slaState } from '../src/modules/analytics/analytics.sla.js';

let admin: { token: string; id: string };
beforeAll(async () => {
  admin = await createPlatformAdmin('ADMIN');
});

describe('period engine (Africa/Lagos)', () => {
  // 2026-03-10 23:30 UTC is already 11 March in Lagos.
  const now = new Date('2026-03-10T23:30:00Z');
  const q = { period: 'last_7', compare: 'previous_period', groupBy: 'auto' } as const;

  it('uses Lagos calendar days and an equal-length previous period', () => {
    const r = resolveRange(q, now);
    expect(r.fromDate).toBe('2026-03-05');
    expect(r.toDate).toBe('2026-03-11');
    expect(r.from.toISOString()).toBe('2026-03-04T23:00:00.000Z'); // Lagos midnight
    expect(r.previous).toMatchObject({ fromDate: '2026-02-26', toDate: '2026-03-04' });
    expect(r.groupBy).toBe('day');
    expect(r.buckets).toHaveLength(7);
  });

  it('auto-buckets long periods by week (Monday starts) and month, and compares with last year', () => {
    const quarter = resolveRange({ ...q, period: 'last_90' }, now);
    expect(quarter.groupBy).toBe('week');
    expect(new Date(`${quarter.buckets[0]}T00:00:00Z`).getUTCDay()).toBe(1);
    const year = resolveRange({ ...q, period: 'custom', from: '2025-01-01', to: '2025-12-31', compare: 'previous_year' }, now);
    expect(year.groupBy).toBe('month');
    expect(year.buckets).toHaveLength(12);
    expect(year.previous).toMatchObject({ fromDate: '2024-01-01', toDate: '2024-12-31' });
  });

  it('rejects bad custom ranges', () => {
    expect(() => resolveRange({ ...q, period: 'custom', from: '2026-03-05' }, now)).toThrow();
    expect(() => resolveRange({ ...q, period: 'custom', from: '2026-03-05', to: '2026-03-01' }, now)).toThrow();
    expect(() => resolveRange({ ...q, period: 'custom', from: '2026-03-01', to: '2026-03-20' }, now)).toThrow(); // future
    expect(() => resolveRange({ ...q, period: 'custom', from: '2025-01-01', to: '2025-12-31', groupBy: 'day' }, now)).toThrow();
  });

  it('metrics carry change and % change, and avoid dividing by zero', () => {
    expect(metric(15, 10)).toEqual({ current: 15, previous: 10, change: 5, changePct: 50 });
    expect(metric(3, 0).changePct).toBeNull();
    expect(metric(3).previous).toBeNull();
  });

  it('SLA badges age from ok to due soon to breached', () => {
    const start = new Date('2026-03-01T00:00:00Z');
    const h = 3600_000;
    expect(slaState(start, 24 * h, start.getTime() + 10 * h).state).toBe('ok');
    expect(slaState(start, 24 * h, start.getTime() + 20 * h).state).toBe('due_soon');
    expect(slaState(start, 24 * h, start.getTime() + 30 * h).state).toBe('breached');
  });
});

describe('admin analytics endpoints', () => {
  beforeAll(async () => {
    // One RED consultation taken by a doctor, so every section has something to count.
    const h = await createHospital();
    const dr = await createDoctor(h, { onDuty: true });
    const p = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(p.token)).send({}).expect(201);
    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(p.token)).send({ text: 'I have chest pain' }).expect(200);
    await api().post(`/api/v1/clinical/encounters/${enc.body.id}/accept`).set(bearer(dr.token)).expect(200);
  });

  it('overview returns compared KPIs and a zero-filled series', async () => {
    const r = await api().get('/api/v1/admin/analytics/overview?period=last_7').set(bearer(admin.token)).expect(200);
    expect(r.body.range).toMatchObject({ period: 'last_7', days: 7, tz: 'Africa/Lagos', groupBy: 'day' });
    expect(r.body.series).toHaveLength(7);
    expect(r.body.kpis.consultations.current).toBeGreaterThanOrEqual(1);
    expect(r.body.kpis.emergencies.current).toBeGreaterThanOrEqual(1);
    expect(r.body.kpis.consultations).toHaveProperty('changePct');
  });

  it('clinical, operations, funnel, geography, leaderboards and revenue all respond', async () => {
    const get = (s: string) => api().get(`/api/v1/admin/analytics/${s}?period=last_30`).set(bearer(admin.token)).expect(200);
    const clinical = await get('clinical');
    expect(clinical.body.demandHeatmap).toHaveLength(7);
    expect(clinical.body.demandHeatmap[0]).toHaveLength(24);
    expect(clinical.body.triageMix.RED.current).toBeGreaterThanOrEqual(1);

    const ops = await get('operations');
    expect(ops.body.byLevel.RED.slaMinutes).toBeGreaterThan(0);
    expect(ops.body.overall.timeToAccept.n).toBeGreaterThanOrEqual(1);
    expect(ops.body.overall.slaMetPct.current).not.toBeNull();

    const funnel = await get('funnel');
    expect(funnel.body.steps.map((s: { key: string }) => s.key)).toEqual(['registered', 'verified', 'started', 'reachedDoctor', 'paidOrWaived', 'completed']);

    expect((await get('geography')).body.rows.length).toBeGreaterThan(0);
    const boards = await get('leaderboards');
    expect(boards.body.hospitals.length).toBeGreaterThan(0);
    expect(boards.body.doctors.length).toBeGreaterThan(0);
    expect((await get('revenue')).body.totals.revenueKobo).toHaveProperty('current');
  });

  it('exports CSV and records the export in the audit trail', async () => {
    const r = await api().get('/api/v1/admin/analytics/export?table=hospitals&period=last_30').set(bearer(admin.token)).expect(200);
    expect(r.headers['content-type']).toContain('text/csv');
    expect(r.text.split('\r\n')[0]).toContain('slaMetPct');
    const logged = await prisma.auditLog.findFirst({ where: { actorId: admin.id, action: 'admin.analytics.export' } });
    expect(logged).not.toBeNull();
  });

  it('validates the period and is closed to non-admins', async () => {
    await api().get('/api/v1/admin/analytics/overview?period=custom&from=2026-01-01').set(bearer(admin.token)).expect(400);
    const p = await createPatient();
    await api().get('/api/v1/admin/analytics/overview').set(bearer(p.token)).expect(403);
    const h = await createHospital();
    await api().get('/api/v1/admin/attention').set(bearer(h.adminToken)).expect(403);
  });

  it('attention queue lists pending hospitals with ageing badges', async () => {
    await createHospital(false);
    const r = await api().get('/api/v1/admin/attention').set(bearer(admin.token)).expect(200);
    expect(r.body.hospitalsToVerify.length).toBeGreaterThan(0);
    expect(['ok', 'due_soon', 'breached']).toContain(r.body.hospitalsToVerify[0].state);
    expect(r.body.sla.hospitalReviewHours).toBe(48);
  });
});

describe('admin account tools', () => {
  it('shows account detail, keeps internal notes, and signs a user out everywhere', async () => {
    const p = await createPatient();
    await api().post(`/api/v1/admin/users/${p.id}/notes`).set(bearer(admin.token)).send({ body: 'Called about a duplicate account' }).expect(201);

    const d = await api().get(`/api/v1/admin/users/${p.id}`).set(bearer(admin.token)).expect(200);
    expect(d.body.notes[0].body).toBe('Called about a duplicate account');
    expect(d.body.sessions.length).toBeGreaterThan(0);
    expect(d.body.counts).toHaveProperty('consultationsAsPatient');

    const out = await api().post(`/api/v1/admin/users/${p.id}/sign-out`).set(bearer(admin.token)).send({ reason: 'Reported lost phone' }).expect(200);
    expect(out.body.sessionsEnded).toBeGreaterThan(0);
    await api().post('/api/v1/auth/refresh').send({ refreshToken: p.refreshToken }).expect(401);
    const after = await api().get(`/api/v1/admin/users/${p.id}`).set(bearer(admin.token)).expect(200);
    expect(after.body.sessions).toHaveLength(0);
  });

  it('an admin cannot force-sign-out the super admin, and a reason is required', async () => {
    const sa = await createPlatformAdmin('SUPER_ADMIN');
    await api().post(`/api/v1/admin/users/${sa.id}/sign-out`).set(bearer(admin.token)).send({ reason: 'Trying it' }).expect(403);
    const p = await createPatient();
    await api().post(`/api/v1/admin/users/${p.id}/sign-out`).set(bearer(admin.token)).send({}).expect(400);
  });
});
