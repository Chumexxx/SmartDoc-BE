import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createDoctor, createHospital, createPatient, createPlatformAdmin } from './helpers.js';
import { prisma } from '../src/core/database/prisma.js';

type Who = 'anon' | 'patient' | 'doctor' | 'hadmin' | 'admin';
let tokens: Record<Exclude<Who, 'anon'>, string>;
let ids: { hospitalId: string; patientId: string; otherPatientId: string; encounterId: string };

beforeAll(async () => {
  const hospital = await createHospital();
  const doctor = await createDoctor(hospital, { onDuty: false });
  const patient = await createPatient();
  const other = await createPatient();
  const admin = await createPlatformAdmin();
  const enc = await api().post('/api/v1/encounters').set(bearer(other.token)).send({}).expect(201);
  tokens = { patient: patient.token, doctor: doctor.token, hadmin: hospital.adminToken, admin: admin.token };
  ids = { hospitalId: hospital.hospitalId, patientId: patient.id, otherPatientId: other.id, encounterId: enc.body.id };
});

/**
 * Every row: a route, and the status each kind of caller must get. "ok" means any 2xx.
 * 404 is expected where the caller may not even learn the resource exists.
 */
const matrix: { name: string; call: (t?: string) => Promise<{ status: number }>; expect: Record<Who, number | 'ok'> }[] = [
  {
    name: 'GET /admin/stats',
    call: (t) => withAuth(api().get('/api/v1/admin/stats'), t),
    expect: { anon: 401, patient: 403, doctor: 403, hadmin: 403, admin: 'ok' },
  },
  {
    name: 'GET /admin/users',
    call: (t) => withAuth(api().get('/api/v1/admin/users'), t),
    expect: { anon: 401, patient: 403, doctor: 403, hadmin: 403, admin: 'ok' },
  },
  {
    name: 'GET /admin/audit',
    call: (t) => withAuth(api().get('/api/v1/admin/audit'), t),
    expect: { anon: 401, patient: 403, doctor: 403, hadmin: 403, admin: 'ok' },
  },
  {
    name: 'GET /clinical/queue',
    call: (t) => withAuth(api().get('/api/v1/clinical/queue'), t),
    expect: { anon: 401, patient: 403, doctor: 'ok', hadmin: 403, admin: 403 },
  },
  {
    name: 'POST /encounters (start consultation)',
    call: (t) => withAuth(api().post('/api/v1/encounters').send({}), t),
    expect: { anon: 401, patient: 'ok', doctor: 403, hadmin: 403, admin: 403 },
  },
  {
    name: 'GET /hospitals/:id/dashboard',
    call: (t) => withAuth(api().get(`/api/v1/hospitals/${ids.hospitalId}/dashboard`), t),
    expect: { anon: 401, patient: 403, doctor: 403, hadmin: 'ok', admin: 403 },
  },
  {
    name: 'GET /hospitals/:id/patients',
    call: (t) => withAuth(api().get(`/api/v1/hospitals/${ids.hospitalId}/patients`), t),
    expect: { anon: 401, patient: 403, doctor: 403, hadmin: 'ok', admin: 403 },
  },
  {
    name: 'GET /clinical/patients/:id (no care relationship)',
    call: (t) => withAuth(api().get(`/api/v1/clinical/patients/${ids.otherPatientId}`), t),
    expect: { anon: 401, patient: 403, doctor: 404, hadmin: 404, admin: 403 },
  },
  {
    name: "GET /encounters/:id (someone else's)",
    call: (t) => withAuth(api().get(`/api/v1/encounters/${ids.encounterId}`), t),
    expect: { anon: 401, patient: 404, doctor: 404, hadmin: 404, admin: 403 },
  },
  {
    name: 'GET /me/patient-profile',
    call: (t) => withAuth(api().get('/api/v1/me/patient-profile'), t),
    expect: { anon: 401, patient: 'ok', doctor: 403, hadmin: 403, admin: 403 },
  },
];

function withAuth(req: ReturnType<ReturnType<typeof api>['get']>, token?: string) {
  return token ? req.set(bearer(token)) : req;
}

describe('RBAC matrix', () => {
  for (const row of matrix) {
    for (const who of ['anon', 'patient', 'doctor', 'hadmin', 'admin'] as Who[]) {
      it(`${row.name} as ${who} → ${row.expect[who]}`, async () => {
        const res = await row.call(who === 'anon' ? undefined : tokens[who]);
        const want = row.expect[who];
        if (want === 'ok') expect(res.status, JSON.stringify((res as { body?: unknown }).body)).toBeLessThan(300);
        else expect(res.status).toBe(want);
      });
    }
  }
});

describe('mass assignment and privilege escalation', () => {
  it('a patient cannot change their own role or status', async () => {
    const res = await api().patch('/api/v1/me').set(bearer(tokens.patient)).send({ role: 'ADMIN' });
    expect(res.status).toBe(400);
    const res2 = await api().patch('/api/v1/me').set(bearer(tokens.patient)).send({ firstName: 'Ok', status: 'ACTIVE' });
    expect(res2.status).toBe(400);
    const u = await prisma.user.findUniqueOrThrow({ where: { id: ids.patientId } });
    expect(u.role).toBe('PATIENT');
  });

  it('there is no public admin registration', async () => {
    const res = await api().post('/api/v1/auth/register/admin').send({ email: 'x@y.z', password: 'Str0ng!Passw0rd', firstName: 'a', lastName: 'b' });
    expect(res.status).toBe(404);
  });

  it('a hospital cannot list a patient until the patient consents', async () => {
    const before = await api().get(`/api/v1/hospitals/${ids.hospitalId}/patients`).set(bearer(tokens.hadmin)).expect(200);
    expect(before.body.find((p: { id: string }) => p.id === ids.patientId)).toBeUndefined();
    await api().post('/api/v1/me/consents').set(bearer(tokens.patient)).send({ hospitalId: ids.hospitalId, scope: 'FULL_RECORD' }).expect(201);
    const after = await api().get(`/api/v1/hospitals/${ids.hospitalId}/patients`).set(bearer(tokens.hadmin)).expect(200);
    expect(after.body.find((p: { id: string }) => p.id === ids.patientId)).toBeTruthy();
    // and full-record consent lets the hospital's clinicians open the record
    await api().get(`/api/v1/clinical/patients/${ids.patientId}`).set(bearer(tokens.hadmin)).expect(200);
  });

  it('the audit log cannot be modified, even by the database user', async () => {
    const row = await prisma.auditLog.findFirstOrThrow();
    await expect(prisma.auditLog.delete({ where: { id: row.id } })).rejects.toThrow();
    await expect(prisma.auditLog.update({ where: { id: row.id }, data: { action: 'tampered' } })).rejects.toThrow();
  });

  it('suspending a user cuts off their existing access token immediately', async () => {
    const p = await createPatient();
    await prisma.user.update({ where: { id: p.id }, data: { status: 'SUSPENDED' } });
    await api().get('/api/v1/me').set(bearer(p.token)).expect(401);
  });
});
