import { describe, expect, it } from 'vitest';
import { api, bearer, createDoctor, createHospital, createPatient } from './helpers.js';
import { prisma } from '../src/core/database/prisma.js';
import { env } from '../src/config/env.js';

type Doc = { token: string; id: string };
type Pat = { token: string; id: string };

/** Patient starts a consultation; `doctor` takes it. Returns the encounter id. */
async function consult(patient: Pat, doctor: Doc) {
  const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
  await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'I have chest pain' }).expect(200); // RED → pool
  await api().post(`/api/v1/clinical/encounters/${enc.body.id}/accept`).set(bearer(doctor.token)).expect(200);
  return enc.body.id as string;
}

const closeDaysAgo = (id: string, days: number) =>
  prisma.encounter.update({ where: { id }, data: { status: 'CLOSED', closedAt: new Date(Date.now() - days * 86400_000) } });

describe('care-team access to the whole medical history', () => {
  it('the treating doctor sees the full history from every hospital, and can open other hospitals’ consultations (read-only)', async () => {
    const lagos = await createHospital();
    const abuja = await createHospital();
    const drA = await createDoctor(lagos, { onDuty: true });
    const drB = await createDoctor(abuja, { onDuty: true });
    const patient = await createPatient();
    const atAbuja = await consult(patient, drB);
    await closeDaysAgo(atAbuja, 200); // old visit elsewhere
    await consult(patient, drA);

    const rec = await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(drA.token)).expect(200);
    expect(rec.body.basis).toBe('TREATING_DOCTOR');
    expect(rec.body.accessUntil).toBeNull(); // consultation still open
    expect(rec.body.encounters.map((e: { id: string }) => e.id)).toContain(atAbuja);

    await api().get(`/api/v1/encounters/${atAbuja}/messages`).set(bearer(drA.token)).expect(200);
    await api().post(`/api/v1/encounters/${atAbuja}/messages`).set(bearer(drA.token)).send({ text: 'hello' }).expect(403);
  });

  it('access continues for the care window after closing, then ends', async () => {
    const h = await createHospital();
    const dr = await createDoctor(h, { onDuty: true });
    const patient = await createPatient();
    const enc = await consult(patient, dr);

    await closeDaysAgo(enc, 1);
    const within = await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(dr.token)).expect(200);
    expect(new Date(within.body.accessUntil).getTime()).toBeGreaterThan(Date.now());

    await closeDaysAgo(enc, env.CARE_ACCESS_DAYS + 1);
    await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(dr.token)).expect(404);
    const list = await api().get('/api/v1/clinical/patients').set(bearer(dr.token)).expect(200);
    expect(list.body.find((p: { id: string }) => p.id === patient.id)).toBeUndefined();
  });

  it('other doctors at the same hospital can view the record while the patient is under its care', async () => {
    const h = await createHospital();
    const dr = await createDoctor(h, { onDuty: true });
    const colleague = await createDoctor(h, { onDuty: false });
    const outsider = await createDoctor(await createHospital(), { onDuty: false });
    const patient = await createPatient();
    const enc = await consult(patient, dr);

    const rec = await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(colleague.token)).expect(200);
    expect(rec.body.basis).toBe('CARE_TEAM');
    await api().get(`/api/v1/encounters/${enc}/messages`).set(bearer(colleague.token)).expect(200);
    const list = await api().get('/api/v1/clinical/patients').set(bearer(colleague.token)).expect(200);
    expect(list.body.find((p: { id: string }) => p.id === patient.id).basis).toBe('CARE_TEAM');

    await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(outsider.token)).expect(404);
  });

  it('a doctor who leaves the hospital loses care-team access immediately', async () => {
    const h = await createHospital();
    const dr = await createDoctor(h, { onDuty: true });
    const colleague = await createDoctor(h, { onDuty: false });
    const patient = await createPatient();
    await consult(patient, dr);
    await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(colleague.token)).expect(200);
    await prisma.hospitalMembership.updateMany({ where: { userId: colleague.id }, data: { active: false } });
    await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(colleague.token)).expect(404);
  });

  it('access reasons and expiry are written to the audit trail', async () => {
    const h = await createHospital();
    const dr = await createDoctor(h, { onDuty: true });
    const patient = await createPatient();
    const enc = await consult(patient, dr);
    await closeDaysAgo(enc, 2);
    await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(dr.token)).expect(200);
    const row = await prisma.auditLog.findFirstOrThrow({ where: { actorId: dr.id, action: 'patient.record.read' }, orderBy: { id: 'desc' } });
    const meta = row.metadata as { basis: string; accessUntil: string };
    expect(meta.basis).toBe('TREATING_DOCTOR');
    expect(meta.accessUntil).toBeTruthy();
  });
});
