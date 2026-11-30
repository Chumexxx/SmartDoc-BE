import { describe, expect, it } from 'vitest';
import { api, bearer, createDoctor, createHospital, createPatient } from './helpers.js';
import { prisma } from '../src/core/database/prisma.js';

async function treatedCase() {
  const hospital = await createHospital();
  const doctor = await createDoctor(hospital, { onDuty: true });
  const patient = await createPatient();
  const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
  await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'I have chest pain' }).expect(200); // RED → handoff
  await api().post(`/api/v1/clinical/encounters/${enc.body.id}/accept`).set(bearer(doctor.token)).expect(200);
  await api().post(`/api/v1/clinical/encounters/${enc.body.id}/prescriptions`).set(bearer(doctor.token)).send({ items: [{ drugName: 'Aspirin', dose: '300mg', frequency: 'once' }] }).expect(201);
  return { hospital, doctor, patient, encounterId: enc.body.id as string };
}

describe('doctors pulling patient records', () => {
  it('a treating doctor sees the patient in "My patients" and can pull the full record', async () => {
    const { doctor, patient, encounterId } = await treatedCase();
    const list = await api().get('/api/v1/clinical/patients').set(bearer(doctor.token)).expect(200);
    const row = list.body.find((p: { id: string }) => p.id === patient.id);
    expect(row.basis).toBe('TREATING_DOCTOR');

    const rec = await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(doctor.token)).expect(200);
    expect(rec.body.basis).toBe('TREATING_DOCTOR');
    expect(rec.body.prescriptions[0].items[0].drugName).toBe('Aspirin');
    const enc = rec.body.encounters.find((e: { id: string }) => e.id === encounterId);
    expect(enc.triage.some((t: { level: string }) => t.level === 'RED')).toBe(true);
    expect(enc.summary).not.toBeNull();

    const log = await prisma.auditLog.findFirstOrThrow({ where: { actorId: doctor.id, action: 'patient.record.read', patientId: patient.id }, orderBy: { id: 'desc' } });
    expect((log.metadata as { basis: string }).basis).toBe('TREATING_DOCTOR');
  });

  it('a doctor with no relationship to the patient cannot list or open their record', async () => {
    const { patient } = await treatedCase();
    const other = await createDoctor(await createHospital(), { onDuty: false });
    const list = await api().get('/api/v1/clinical/patients').set(bearer(other.token)).expect(200);
    expect(list.body.find((p: { id: string }) => p.id === patient.id)).toBeUndefined();
    await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(other.token)).expect(404);
  });

  it('full-record consent to a hospital lets its doctors pull the record, until the patient withdraws it', async () => {
    const hospital = await createHospital();
    const doctor = await createDoctor(hospital, { onDuty: false });
    const patient = await createPatient();
    await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(doctor.token)).expect(404);
    const consent = await api().post('/api/v1/me/consents').set(bearer(patient.token)).send({ hospitalId: hospital.hospitalId, scope: 'FULL_RECORD' }).expect(201);
    const rec = await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(doctor.token)).expect(200);
    expect(rec.body.basis).toBe('HOSPITAL_CONSENT');
    await api().delete(`/api/v1/me/consents/${consent.body.id}`).set(bearer(patient.token)).expect(204);
    await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(doctor.token)).expect(404);
  });

  it('"Only consultations" consent does not open the full record', async () => {
    const hospital = await createHospital();
    const doctor = await createDoctor(hospital, { onDuty: false });
    const patient = await createPatient();
    await api().post('/api/v1/me/consents').set(bearer(patient.token)).send({ hospitalId: hospital.hospitalId, scope: 'ENCOUNTERS_ONLY' }).expect(201);
    await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(doctor.token)).expect(404);
  });

  it('a doctor whose licence is not verified cannot pull records, even with consent', async () => {
    const hospital = await createHospital();
    const doctor = await createDoctor(hospital, { verified: false });
    const patient = await createPatient();
    await api().post('/api/v1/me/consents').set(bearer(patient.token)).send({ hospitalId: hospital.hospitalId, scope: 'FULL_RECORD' }).expect(201);
    expect((await api().get('/api/v1/clinical/patients').set(bearer(doctor.token)).expect(200)).body).toEqual([]);
    await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(doctor.token)).expect(404);
  });

  it('patients cannot use the clinician endpoints', async () => {
    const p = await createPatient();
    await api().get('/api/v1/clinical/patients').set(bearer(p.token)).expect(403);
  });
});
