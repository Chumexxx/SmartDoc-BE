import { describe, expect, it } from 'vitest';
import { api, bearer, createDoctor, createHospital, createPatient, createPlatformAdmin } from './helpers.js';
import { prisma } from '../src/core/database/prisma.js';
import { verifyChain, stableStringify } from '../src/modules/audit/audit.service.js';

describe('audit trail', () => {
  it('chains every new entry to the previous one', async () => {
    const p = await createPatient();
    await api().get('/api/v1/me/patient-profile').set(bearer(p.token)).expect(200);
    const rows = await prisma.auditLog.findMany({ where: { hash: { not: null } }, orderBy: { id: 'desc' }, take: 2 });
    expect(rows[0]!.prevHash).toBe(rows[1]!.hash);
    const report = await verifyChain();
    expect(report.ok).toBe(true);
    expect(report.checked).toBeGreaterThan(0);
  });

  it('detects an entry altered by someone who bypassed the append-only trigger', async () => {
    const p = await createPatient();
    await api().get('/api/v1/me/patient-profile').set(bearer(p.token)).expect(200);
    const target = await prisma.auditLog.findFirstOrThrow({ where: { patientId: p.id, hash: { not: null } }, orderBy: { id: 'desc' } });
    // Simulate a malicious database owner: disable the trigger, rewrite history, re-enable.
    await prisma.$executeRawUnsafe('ALTER TABLE "AuditLog" DISABLE TRIGGER audit_log_no_update');
    try {
      await prisma.$executeRaw`UPDATE "AuditLog" SET action = 'auth.login' WHERE id = ${target.id}`;
      const broken = await verifyChain();
      expect(broken.ok).toBe(false);
      expect(broken.firstBrokenId).toBe(target.id.toString());
      expect(broken.problem).toMatch(/modified/);
    } finally {
      await prisma.$executeRaw`UPDATE "AuditLog" SET action = ${target.action} WHERE id = ${target.id}`;
      await prisma.$executeRawUnsafe('ALTER TABLE "AuditLog" ENABLE TRIGGER audit_log_no_update');
    }
    expect((await verifyChain()).ok).toBe(true);
  });

  it('admins can search, verify and export the trail; each of those is itself audited', async () => {
    const admin = await createPlatformAdmin();
    const p = await createPatient();
    await api().get('/api/v1/me/patient-profile').set(bearer(p.token)).expect(200);
    const list = await api().get('/api/v1/admin/audit').query({ patientId: p.id }).set(bearer(admin.token)).expect(200);
    expect(list.body.total).toBeGreaterThan(0);
    expect(list.body.items[0].patient.id).toBe(p.id);
    expect(list.body.items[0].description).toBeTruthy();
    const verify = await api().get('/api/v1/admin/audit/verify').set(bearer(admin.token)).expect(200);
    expect(verify.body.ok).toBe(true);
    const csv = await api().get('/api/v1/admin/audit/export').query({ patientId: p.id }).set(bearer(admin.token)).expect(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text.split('\r\n')[0]).toMatch(/^id,time,action/);
    const meta = await prisma.auditLog.findMany({ where: { actorId: admin.id, action: { in: ['admin.audit.read', 'admin.audit.verify', 'admin.audit.export'] } } });
    expect(meta.map((m) => m.action).sort()).toEqual(['admin.audit.export', 'admin.audit.read', 'admin.audit.verify']);
  });

  it('patients see who opened their records, in plain English', async () => {
    const hospital = await createHospital();
    const doctor = await createDoctor(hospital, { onDuty: true });
    const p = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(p.token)).send({}).expect(201);
    await api().post(`/api/v1/encounters/${enc.body.id}/request-doctor`).set(bearer(p.token)).expect(200);
    await api().post(`/api/v1/clinical/encounters/${enc.body.id}/accept`).set(bearer(doctor.token)).expect(200);
    await api().get(`/api/v1/clinical/patients/${p.id}`).set(bearer(doctor.token)).expect(200);
    const log = await api().get('/api/v1/me/access-log').set(bearer(p.token)).expect(200);
    const entry = log.body.find((r: { action: string }) => r.action === 'patient.record.read');
    expect(entry.actorName).toBe('Musa Bello');
    expect(entry.description).toBe("Opened a patient's full record");
  });

  it('hashes JSON independently of key order', () => {
    expect(stableStringify({ b: 1, a: [{ d: 2, c: 3 }] })).toBe(stableStringify({ a: [{ c: 3, d: 2 }], b: 1 }));
  });
});
