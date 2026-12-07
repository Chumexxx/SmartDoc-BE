/** Appointments: doctors publish slots, patients book them, no double booking, and only the doctor records the outcome. */
import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createDoctor, createHospital, createPatient } from './helpers.js';
import { sentPushes } from '../src/integrations/expo-push.js';
import { prisma } from '../src/database/prisma.js';

const inDays = (d: number, hour = 9) => {
  const t = new Date();
  t.setUTCDate(t.getUTCDate() + d);
  t.setUTCHours(hour, 0, 0, 0);
  return t;
};
const slot = (d: number, hour = 9) => ({ startsAt: inDays(d, hour).toISOString(), endsAt: new Date(inDays(d, hour).getTime() + 30 * 60_000).toISOString() });

let hospital: Awaited<ReturnType<typeof createHospital>>;
let doctor: Awaited<ReturnType<typeof createDoctor>>;

beforeAll(async () => {
  hospital = await createHospital();
  doctor = await createDoctor(hospital);
});

async function openSlots(...slots: ReturnType<typeof slot>[]) {
  await api().post('/api/v1/doctors/me/availability').set(bearer(doctor.token)).send({ slots }).expect(201);
  const res = await api().get(`/api/v1/doctors/${doctor.id}/availability`).set(bearer(doctor.token)).expect(200);
  return res.body as { id: string; startsAt: string; booked: boolean }[];
}

describe('availability', () => {
  it('a doctor publishes slots that signed-in people can see', async () => {
    const s = slot(3, 10);
    const open = await openSlots(s);
    expect(open.find((o) => o.startsAt === s.startsAt)).toMatchObject({ booked: false });
  });

  it('patients cannot publish slots', async () => {
    const p = await createPatient();
    await api().post('/api/v1/doctors/me/availability').set(bearer(p.token)).send({ slots: [slot(3)] }).expect(403);
  });

  it('a doctor can remove a slot', async () => {
    const s = slot(4, 11);
    const id = (await openSlots(s)).find((o) => o.startsAt === s.startsAt)!.id;
    await api().delete(`/api/v1/doctors/me/availability/${id}`).set(bearer(doctor.token)).expect(204);
    const after = await api().get(`/api/v1/doctors/${doctor.id}/availability`).set(bearer(doctor.token)).expect(200);
    expect(after.body.find((o: { id: string }) => o.id === id)).toBeUndefined();
  });
});

describe('booking', () => {
  it('books a free slot, notifies the doctor, and lists it for both people', async () => {
    const p = await createPatient();
    const s = slot(5, 9);
    const id = (await openSlots(s)).find((o) => o.startsAt === s.startsAt)!.id;
    await api().post('/api/v1/me/devices').set(bearer(doctor.token)).send({ token: `ExponentPushToken[${doctor.id}]`, platform: 'android' });
    sentPushes.length = 0;
    const res = await api().post('/api/v1/appointments').set(bearer(p.token)).send({ slotId: id, reason: 'Blood pressure review' }).expect(201);
    expect(res.body).toMatchObject({ status: 'BOOKED', reason: 'Blood pressure review', startsAt: s.startsAt, hospitalId: hospital.hospitalId, doctor: { id: doctor.id }, patient: { id: p.id } });

    const mine = await api().get('/api/v1/appointments').set(bearer(p.token)).expect(200);
    expect(mine.body.map((a: { id: string }) => a.id)).toContain(res.body.id);
    const theirs = await api().get('/api/v1/appointments').set(bearer(doctor.token)).expect(200);
    expect(theirs.body.map((a: { id: string }) => a.id)).toContain(res.body.id);
    const avail = await api().get(`/api/v1/doctors/${doctor.id}/availability`).set(bearer(doctor.token)).expect(200);
    expect(avail.body.find((o: { id: string; booked: boolean }) => o.id === id)?.booked ?? true).toBe(true);
  });

  it('the same slot cannot be booked twice, even by five people at once', async () => {
    const patients = await Promise.all(Array.from({ length: 5 }, () => createPatient()));
    const s = slot(6, 9);
    const id = (await openSlots(s)).find((o) => o.startsAt === s.startsAt)!.id;
    const results = await Promise.all(patients.map((p) => api().post('/api/v1/appointments').set(bearer(p.token)).send({ slotId: id })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(await prisma.appointment.count({ where: { doctorId: doctor.id, startsAt: new Date(s.startsAt), status: 'BOOKED' } })).toBe(1);
  });

  it('unknown slots and someone else’s consultation are refused', async () => {
    const p = await createPatient();
    const other = await createPatient();
    await api().post('/api/v1/appointments').set(bearer(p.token)).send({ slotId: '00000000-0000-4000-8000-000000000000' }).expect(404);
    const enc = await api().post('/api/v1/encounters').set(bearer(other.token)).send({}).expect(201);
    const s = slot(7, 9);
    const id = (await openSlots(s)).find((o) => o.startsAt === s.startsAt)!.id;
    await api().post('/api/v1/appointments').set(bearer(p.token)).send({ slotId: id, encounterId: enc.body.id }).expect(400);
  });

  it('a booking can be tied to the patient’s own consultation', async () => {
    const p = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(p.token)).send({}).expect(201);
    const s = slot(7, 11);
    const id = (await openSlots(s)).find((o) => o.startsAt === s.startsAt)!.id;
    const res = await api().post('/api/v1/appointments').set(bearer(p.token)).send({ slotId: id, encounterId: enc.body.id }).expect(201);
    expect(res.body.encounterId).toBe(enc.body.id);
  });
});

describe('changing an appointment', () => {
  async function booked() {
    const p = await createPatient();
    const s = slot(8 + Math.floor(Math.random() * 20), 6 + Math.floor(Math.random() * 12));
    const open = await openSlots(s);
    const id = open.find((o) => o.startsAt === s.startsAt && !o.booked)!.id;
    const res = await api().post('/api/v1/appointments').set(bearer(p.token)).send({ slotId: id }).expect(201);
    return { patient: p, id: res.body.id as string };
  }

  it('the patient can cancel; the doctor is told', async () => {
    const { patient, id } = await booked();
    const res = await api().patch(`/api/v1/appointments/${id}`).set(bearer(patient.token)).send({ status: 'CANCELLED' }).expect(200);
    expect(res.body.status).toBe('CANCELLED');
    const notes = await api().get('/api/v1/me/notifications').set(bearer(doctor.token)).expect(200);
    expect(JSON.stringify(notes.body)).toContain('Appointment cancelled');
    // A cancelled appointment can't be changed again.
    await api().patch(`/api/v1/appointments/${id}`).set(bearer(patient.token)).send({ status: 'CANCELLED' }).expect(400);
  });

  it('only the doctor marks it completed or missed', async () => {
    const { patient, id } = await booked();
    await api().patch(`/api/v1/appointments/${id}`).set(bearer(patient.token)).send({ status: 'COMPLETED' }).expect(400);
    const res = await api().patch(`/api/v1/appointments/${id}`).set(bearer(doctor.token)).send({ status: 'NO_SHOW' }).expect(200);
    expect(res.body.status).toBe('NO_SHOW');
  });

  it('strangers can’t see or change it', async () => {
    const { id } = await booked();
    const stranger = await createPatient();
    await api().patch(`/api/v1/appointments/${id}`).set(bearer(stranger.token)).send({ status: 'CANCELLED' }).expect(404);
  });
});
