import { describe, expect, it } from 'vitest';
import { api, bearer, createDoctor, createHospital, createPatient } from './helpers.js';
import { prisma } from '../src/database/prisma.js';
import { careService } from '../src/services/care.service.js';
import { doseTimes } from '../src/rules/reminders.rules.js';

/** A paid consultation with a doctor. */
async function treated() {
  const hospital = await createHospital();
  const doctor = await createDoctor(hospital, { onDuty: true });
  const patient = await createPatient();
  const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
  await api().post(`/api/v1/encounters/${enc.body.id}/request-doctor`).set(bearer(patient.token)).expect(200);
  await api().post(`/api/v1/clinical/encounters/${enc.body.id}/accept`).set(bearer(doctor.token)).expect(200);
  const pay = await api().post(`/api/v1/payments/encounters/${enc.body.id}`).set(bearer(patient.token)).send({}).expect(200);
  await api().get(new URL(pay.body.authorizationUrl).pathname).expect(200);
  return { doctor, patient, encounterId: enc.body.id as string };
}

describe('dose times (Lagos time)', () => {
  it('starts at the next dose time and gives times-a-day × days doses', () => {
    // 15:00 in Lagos (14:00 UTC), twice a day for 2 days: 20:00 today, then 08:00 and 20:00 tomorrow, then 08:00.
    const t = doseTimes(new Date('2026-12-01T14:00:00Z'), 2, 2).map((d) => d.toISOString());
    expect(t).toEqual(['2026-12-01T19:00:00.000Z', '2026-12-02T07:00:00.000Z', '2026-12-02T19:00:00.000Z', '2026-12-03T07:00:00.000Z']);
    expect(doseTimes(new Date(), 5, 3)).toEqual([]); // more than 4 a day isn't scheduled
  });
});

describe('medicine reminders', () => {
  it('a prescription with a schedule reminds every dose; the patient ticks them off and the doctor sees adherence', async () => {
    const { doctor, patient, encounterId } = await treated();
    const rx = await api()
      .post(`/api/v1/clinical/encounters/${encounterId}/prescriptions`)
      .set(bearer(doctor.token))
      .send({ items: [{ drugName: 'Amoxicillin', strength: '500mg', dose: '1 capsule', frequency: 'three times a day', durationDays: 5, timesPerDay: 3 }, { drugName: 'Paracetamol', dose: '2 tablets', frequency: 'when needed' }] })
      .expect(201);
    expect(rx.body.items[0].timesPerDay).toBe(3);
    const reminders = await prisma.doseReminder.findMany({ where: { item: { prescriptionId: rx.body.id } }, orderBy: { dueAt: 'asc' } });
    expect(reminders).toHaveLength(15); // only the scheduled item

    // The first dose comes due: in-app notification (and push), marked sent.
    const first = reminders[0]!;
    expect(await careService.sendDueReminders(new Date(first.dueAt.getTime() + 60_000))).toBeGreaterThanOrEqual(1);
    const note = await prisma.notification.findFirstOrThrow({ where: { userId: patient.id, type: 'medicine.reminder' } });
    expect(note.body).toBe('Amoxicillin 500mg, 1 capsule');
    expect((await prisma.doseReminder.findUniqueOrThrow({ where: { id: first.id } })).sentAt).toBeTruthy();

    await api().post(`/api/v1/me/medicines/reminders/${first.id}/taken`).set(bearer(patient.token)).expect(200);
    const meds = await api().get('/api/v1/me/medicines').set(bearer(patient.token)).expect(200);
    expect(meds.body[0]).toMatchObject({ prescriptionId: rx.body.id, remindersEnabled: true, items: [expect.objectContaining({ name: 'Amoxicillin 500mg, 1 capsule', timesPerDay: 3 })] });

    // Turning reminders off stops them; revoking the prescription removes the rest.
    await api().post(`/api/v1/me/prescriptions/${rx.body.id}/reminders`).set(bearer(patient.token)).send({ enabled: false }).expect(200);
    expect(await careService.sendDueReminders(new Date(reminders[1]!.dueAt.getTime() + 60_000))).toBe(0);
    await api().post(`/api/v1/clinical/prescriptions/${rx.body.id}/revoke`).set(bearer(doctor.token)).expect(200);
    expect(await prisma.doseReminder.count({ where: { item: { prescriptionId: rx.body.id }, sentAt: null } })).toBe(0);
  });
});

describe('follow-up check-ins', () => {
  it('the doctor schedules one; on the day the patient is asked; "worse" opens a new triaged consultation and alerts the doctor', async () => {
    const { doctor, patient, encounterId } = await treated();
    const f = await api().post(`/api/v1/clinical/encounters/${encounterId}/follow-ups`).set(bearer(doctor.token)).send({ afterDays: 3, note: 'Check the fever has gone' }).expect(201);
    expect(f.body.status).toBe('SCHEDULED');
    // Only the treating doctor can schedule.
    await api().post(`/api/v1/clinical/encounters/${encounterId}/follow-ups`).set(bearer(patient.token)).send({ afterDays: 3 }).expect(403);

    await careService.sendDueFollowUps(new Date(Date.now() + 4 * 86400_000));
    const waiting = await api().get('/api/v1/me/follow-ups').set(bearer(patient.token)).expect(200);
    expect(waiting.body).toEqual([expect.objectContaining({ id: f.body.id, status: 'SENT', note: 'Check the fever has gone' })]);
    expect(await prisma.notification.count({ where: { userId: patient.id, type: 'follow_up.check_in' } })).toBe(1);

    const answer = await api().post(`/api/v1/me/follow-ups/${f.body.id}/respond`).set(bearer(patient.token)).send({ feeling: 'WORSE', note: 'The fever is back and I am shivering' }).expect(200);
    expect(answer.body.status).toBe('WORSE');
    const fresh = await prisma.encounter.findUniqueOrThrow({ where: { id: answer.body.encounterId }, include: { messages: true } });
    expect(fresh.patientId).toBe(patient.id);
    expect(fresh.messages.some((m) => m.senderType === 'AI')).toBe(true); // the assistant has taken it up
    expect(await prisma.notification.count({ where: { userId: doctor.id, type: 'follow_up.answer' } })).toBe(1);

    await api().post(`/api/v1/me/follow-ups/${f.body.id}/respond`).set(bearer(patient.token)).send({ feeling: 'BETTER' }).expect(400);
  });
});
