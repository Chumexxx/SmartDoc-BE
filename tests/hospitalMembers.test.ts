import { describe, expect, it } from 'vitest';
import { api, bearer, createDoctor, createHospital, createPatient, loginWithMfa, PASSWORD, uniqueEmail } from './helpers.js';
import { sentEmails } from '../src/integrations/email.js';
import { prisma } from '../src/database/prisma.js';

const inviteToken = (email: string) => [...sentEmails].reverse().find((m) => m.to === email)!.text.match(/\/invite\/([A-Za-z0-9_-]+)/)![1]!;

/** Patient starts a RED consultation and `doctor` takes it. */
async function consult(patient: { token: string }, doctor: { token: string }) {
  const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
  await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'I have chest pain' }).expect(200);
  await api().post(`/api/v1/clinical/encounters/${enc.body.id}/accept`).set(bearer(doctor.token)).expect(200);
  return enc.body.id as string;
}

describe('hospital accounts: administrators and doctors only', () => {
  it('there is no staff role; a hospital can add co-administrators, each with their own login', async () => {
    const h = await createHospital();
    await api().post(`/api/v1/hospitals/${h.hospitalId}/invites`).set(bearer(h.adminToken)).send({ email: uniqueEmail('s'), firstName: 'S', lastName: 'T', role: 'STAFF' }).expect(400);
    const email = uniqueEmail('coadmin');
    await api().post(`/api/v1/hospitals/${h.hospitalId}/invites`).set(bearer(h.adminToken)).send({ email, firstName: 'Ifeoma', lastName: 'Nwosu', role: 'ADMIN' }).expect(201);
    await api().post(`/api/v1/auth/invites/${inviteToken(email)}/accept`).send({ password: PASSWORD, acceptTerms: true }).expect(200);
    const co = await loginWithMfa(email);
    await api().patch(`/api/v1/hospitals/${h.hospitalId}`).set(bearer(co.token)).send({ consultationFeeKobo: 250000 }).expect(200);
    await api().get(`/api/v1/hospitals/${h.hospitalId}/audit`).set(bearer(co.token)).expect(200);
  });

  it('an administrator cannot remove themselves or the last administrator', async () => {
    const h = await createHospital();
    await api().post(`/api/v1/hospitals/${h.hospitalId}/members/${h.adminId}/revoke`).set(bearer(h.adminToken)).send({ reason: 'Testing' }).expect(400);
  });

  it('a hospital awaiting verification cannot invite doctors yet', async () => {
    const h = await createHospital(false);
    const res = await api()
      .post(`/api/v1/hospitals/${h.hospitalId}/invites`)
      .set(bearer(h.adminToken))
      .send({ email: uniqueEmail('early'), firstName: 'Ada', lastName: 'Eze', role: 'DOCTOR' })
      .expect(403);
    expect(res.body.error.message).toMatch(/verified/);
    await api()
      .post(`/api/v1/hospitals/${h.hospitalId}/invites/import`)
      .set(bearer(h.adminToken))
      .attach('file', Buffer.from('first name,last name,email\nAda,Eze,ada@example.ng'), { filename: 'roster.csv', contentType: 'text/csv' })
      .expect(403);
  });

  it('a hospital user cannot act on another hospital', async () => {
    const a = await createHospital();
    const b = await createHospital();
    const dr = await createDoctor(b);
    await api().get(`/api/v1/hospitals/${b.hospitalId}/dashboard`).set(bearer(a.adminToken)).expect(404);
    await api().post(`/api/v1/hospitals/${b.hospitalId}/members/${dr.id}/revoke`).set(bearer(a.adminToken)).send({ reason: 'Not ours' }).expect(404);
  });
});

describe('doctors joining and leaving hospitals', () => {
  it('a hospital revokes a doctor: access ends at once, open cases go back to the queue, the doctor is told why', async () => {
    const h = await createHospital();
    const dr = await createDoctor(h, { onDuty: true });
    const colleague = await createDoctor(h, { onDuty: true });
    const patient = await createPatient();
    const enc = await consult(patient, dr);
    await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(dr.token)).expect(200);

    const r = await api().post(`/api/v1/hospitals/${h.hospitalId}/members/${dr.id}/revoke`).set(bearer(h.adminToken)).send({ reason: 'No longer working here' }).expect(200);
    expect(r.body.requeued).toBe(1);

    const e = await prisma.encounter.findUniqueOrThrow({ where: { id: enc } });
    expect(e.status).toBe('AWAITING_DOCTOR');
    expect(e.doctorId).toBeNull();
    expect(await prisma.handoff.count({ where: { encounterId: enc, status: 'PENDING' } })).toBe(1);
    const msgs = await api().get(`/api/v1/encounters/${enc}/messages`).set(bearer(patient.token)).expect(200);
    expect(JSON.stringify(msgs.body)).toMatch(/no longer available/);

    await api().get(`/api/v1/clinical/patients/${patient.id}`).set(bearer(dr.token)).expect(404);
    await api().get(`/api/v1/encounters/${enc}/messages`).set(bearer(dr.token)).expect(404);
    expect((await api().get('/api/v1/clinical/queue').set(bearer(dr.token)).expect(200)).body).toEqual([]);
    await api().post('/api/v1/doctors/me/duty').set(bearer(dr.token)).send({ onDuty: true }).expect(403);
    expect((await prisma.doctorProfile.findUniqueOrThrow({ where: { userId: dr.id } })).onDuty).toBe(false);
    expect(sentEmails.some((m) => m.to === dr.email && /access to .* has ended/i.test(m.subject) && m.text.includes('No longer working here'))).toBe(true);

    // A colleague picks the case up.
    await api().post(`/api/v1/clinical/encounters/${enc}/accept`).set(bearer(colleague.token)).expect(200);

    const members = await api().get(`/api/v1/hospitals/${h.hospitalId}/members?status=former`).set(bearer(h.adminToken)).expect(200);
    expect(members.body.find((m: { userId: string }) => m.userId === dr.id)).toMatchObject({ active: false, endedBy: 'HOSPITAL', endReason: 'No longer working here' });
    const mine = await api().get('/api/v1/doctors/me/hospitals').set(bearer(dr.token)).expect(200);
    expect(mine.body[0]).toMatchObject({ active: false, endedBy: 'HOSPITAL' });
  });

  it('a doctor joins a second hospital with their account, resigns from the first, and keeps working', async () => {
    const a = await createHospital();
    const b = await createHospital();
    const dr = await createDoctor(a, { onDuty: true });

    await api().post(`/api/v1/hospitals/${b.hospitalId}/invites`).set(bearer(b.adminToken)).send({ email: dr.email, firstName: 'Musa', lastName: 'Bello', role: 'DOCTOR' }).expect(201);
    const token = inviteToken(dr.email);
    expect((await api().get(`/api/v1/auth/invites/${token}`).expect(200)).body.accountExists).toBe(true);
    await api().post(`/api/v1/auth/invites/${token}/accept`).send({ password: PASSWORD, mdcnLicenseNumber: 'MDCN/X', acceptTerms: true }).expect(409);
    const someoneElse = await createPatient();
    await api().post(`/api/v1/auth/invites/${token}/join`).set(bearer(someoneElse.token)).expect(404);
    const joined = await api().post(`/api/v1/auth/invites/${token}/join`).set(bearer(dr.token)).expect(200);
    expect(joined.body.hospitalId).toBe(b.hospitalId);
    expect((await prisma.doctorProfile.findUniqueOrThrow({ where: { userId: dr.id } })).verificationStatus).toBe('VERIFIED'); // carried over

    const patient = await createPatient();
    const enc = await consult(patient, dr);
    await prisma.encounter.update({ where: { id: enc }, data: { hospitalId: a.hospitalId } });
    const res = await api().post(`/api/v1/doctors/me/hospitals/${a.hospitalId}/resign`).set(bearer(dr.token)).send({ reason: 'Moving to Abuja' }).expect(200);
    expect(res.body.requeued).toBe(1);
    expect(await prisma.notification.findFirst({ where: { userId: a.adminId, type: 'membership.resigned' } })).not.toBeNull();

    expect((await prisma.doctorProfile.findUniqueOrThrow({ where: { userId: dr.id } })).onDuty).toBe(true); // still part of b
    const hospitals = await api().get('/api/v1/doctors/me/hospitals').set(bearer(dr.token)).expect(200);
    expect(hospitals.body.map((x: { hospitalId: string; active: boolean }) => [x.hospitalId, x.active])).toEqual(expect.arrayContaining([[a.hospitalId, false], [b.hospitalId, true]]));
    await api().post(`/api/v1/doctors/me/hospitals/${a.hospitalId}/resign`).set(bearer(dr.token)).send({}).expect(404);
  });

  it('a hospital takes a doctor back by inviting them again', async () => {
    const h = await createHospital();
    const dr = await createDoctor(h);
    await api().post(`/api/v1/hospitals/${h.hospitalId}/members/${dr.id}/revoke`).set(bearer(h.adminToken)).send({ reason: 'Contract ended' }).expect(200);
    await api().post(`/api/v1/hospitals/${h.hospitalId}/invites`).set(bearer(h.adminToken)).send({ email: dr.email, firstName: 'Musa', lastName: 'Bello', role: 'DOCTOR' }).expect(201);
    await api().post(`/api/v1/auth/invites/${inviteToken(dr.email)}/join`).set(bearer(dr.token)).expect(200);
    const m = await prisma.hospitalMembership.findUniqueOrThrow({ where: { userId_hospitalId: { userId: dr.id, hospitalId: h.hospitalId } } });
    expect(m).toMatchObject({ active: true, endedAt: null, endReason: null });
    await api().post(`/api/v1/hospitals/${h.hospitalId}/invites`).set(bearer(h.adminToken)).send({ email: dr.email, firstName: 'Musa', lastName: 'Bello', role: 'DOCTOR' }).expect(409);
  });
});
