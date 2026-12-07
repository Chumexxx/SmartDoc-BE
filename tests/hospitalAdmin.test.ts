/** Running a hospital (profile, documents, invitations, rosters, dashboard) and a person's own account and data. */
import { beforeAll, describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { api, bearer, createDoctor, createHospital, createPatient, uniqueEmail } from './helpers.js';
import { prisma } from '../src/database/prisma.js';

const PNG = Buffer.from('89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C4890000000D4944415478DA63F8FFFF3F0005FE02FEA7D605A40000000049454E44AE426082', 'hex');

let hospital: Awaited<ReturnType<typeof createHospital>>;
beforeAll(async () => {
  hospital = await createHospital();
});
const H = (path = '') => `/api/v1/hospitals/${hospital.hospitalId}${path}`;
const asAdmin = () => bearer(hospital.adminToken);

describe('the hospital profile', () => {
  it('the admin reads and updates it; patients find it by name once verified', async () => {
    const got = await api().get(H()).set(asAdmin()).expect(200);
    expect(got.body.id).toBe(hospital.hospitalId);
    const name = `Ikeja Specialist ${Date.now()}`;
    const res = await api().patch(H()).set(asAdmin()).send({ name, specialties: ['Cardiology'], emergencyServices: true, consultationFeeKobo: 450000 }).expect(200);
    expect(res.body).toMatchObject({ name, specialties: ['Cardiology'], emergencyServices: true, consultationFeeKobo: 450000 });
    const p = await createPatient();
    const found = await api().get('/api/v1/hospitals').query({ q: name }).set(bearer(p.token)).expect(200);
    expect(found.body.map((h: { id: string }) => h.id)).toEqual([hospital.hospitalId]);
  });

  it('other hospitals’ admins and doctors can’t read or change it', async () => {
    const other = await createHospital();
    const refused = [403, 404]; // outsiders aren't told whether the hospital exists
    expect(refused).toContain((await api().get(H()).set(bearer(other.adminToken))).status);
    expect(refused).toContain((await api().patch(H()).set(bearer(other.adminToken)).send({ name: 'Taken over' })).status);
    const doctor = await createDoctor(hospital);
    expect(refused).toContain((await api().patch(H()).set(bearer(doctor.token)).send({ name: 'Taken over' })).status);
    expect((await api().get(H()).set(asAdmin()).expect(200)).body.name).not.toBe('Taken over');
  });

  it('uploads registration documents (images or PDFs only)', async () => {
    const res = await api().post(H('/documents')).set(asAdmin()).attach('file', PNG, { filename: 'cac.png', contentType: 'image/png' }).expect(201);
    expect(res.body.id).toBeTruthy();
    await api().post(H('/documents')).set(asAdmin()).attach('file', Buffer.from('#!/bin/sh\necho hi'), { filename: 'x.png', contentType: 'image/png' }).expect(400);
    await api().post(H('/documents')).set(asAdmin()).expect(400);
  });
});

describe('invitations', () => {
  it('lists invitations with their status, and cancels one', async () => {
    const email = uniqueEmail('inv');
    const created = await api().post(H('/invites')).set(asAdmin()).send({ email, firstName: 'Ngozi', lastName: 'Okafor', role: 'DOCTOR' }).expect(201);
    let list = await api().get(H('/invites')).set(asAdmin()).expect(200);
    const row = list.body.find((i: { id: string }) => i.id === created.body.id);
    expect(row).toMatchObject({ email, status: 'PENDING' });
    expect(JSON.stringify(row)).not.toMatch(/tokenHash/);

    await api().delete(H(`/invites/${created.body.id}`)).set(asAdmin()).expect(204);
    list = await api().get(H('/invites')).set(asAdmin()).expect(200);
    expect(list.body.find((i: { id: string }) => i.id === created.body.id).status).toBe('REVOKED');
    await api().delete(H('/invites/00000000-0000-4000-8000-000000000000')).set(asAdmin()).expect(404);
  });

  it('shows expired invitations as expired', async () => {
    const created = await api().post(H('/invites')).set(asAdmin()).send({ email: uniqueEmail('old'), firstName: 'Old', lastName: 'Invite', role: 'DOCTOR' }).expect(201);
    await prisma.invite.update({ where: { id: created.body.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const list = await api().get(H('/invites')).set(asAdmin()).expect(200);
    expect(list.body.find((i: { id: string }) => i.id === created.body.id).status).toBe('EXPIRED');
  });

  it('imports a CSV roster, reporting the rows it couldn’t use', async () => {
    const csv = ['First Name,Last Name,Email,Specialty', `Ade,Bello,${uniqueEmail('csv')},Paediatrics`, `Bisi,Obi,${uniqueEmail('csv')},`, 'Chi,Eze,not-an-email,'].join('\n');
    const res = await api().post(H('/invites/import')).set(asAdmin()).attach('file', Buffer.from(csv), { filename: 'roster.csv', contentType: 'text/csv' }).expect(200);
    expect(res.body.invited).toBe(2);
    expect(res.body.skipped).toEqual([expect.objectContaining({ row: 4, message: expect.stringMatching(/email/) })]);
  });

  it('imports an Excel roster with differently named columns', async () => {
    const sheet = XLSX.utils.json_to_sheet([{ first_name: 'Dayo', surname: 'Ola', 'Email Address': uniqueEmail('xls'), role: 'admin' }]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, 'Staff');
    const file = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const res = await api().post(H('/invites/import')).set(asAdmin()).attach('file', file, { filename: 'roster.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }).expect(200);
    expect(res.body).toEqual({ invited: 1, skipped: [] });
  });

  it('a roster that isn’t a spreadsheet, or no file, is refused', async () => {
    await api().post(H('/invites/import')).set(asAdmin()).attach('file', PNG, { filename: 'roster.csv', contentType: 'text/csv' }).expect(400);
    await api().post(H('/invites/import')).set(asAdmin()).expect(400);
  });

  it('a roster over 500 people is refused with a clear reason', async () => {
    const csv = ['first name,last name,email', ...Array.from({ length: 501 }, (_, i) => `A${i},B,a${i}@x.ng`)].join('\n');
    const res = await api().post(H('/invites/import')).set(asAdmin()).attach('file', Buffer.from(csv), { filename: 'big.csv', contentType: 'text/csv' }).expect(400);
    expect(res.body.error.message).toMatch(/at most 500/);
  });

  it('an unverified hospital can’t invite yet', async () => {
    const pending = await createHospital(false);
    await api().post(`/api/v1/hospitals/${pending.hospitalId}/invites`).set(bearer(pending.adminToken)).send({ email: uniqueEmail('x'), firstName: 'A', lastName: 'B', role: 'DOCTOR' }).expect(403);
  });
});

describe('the dashboard and consented consultations', () => {
  it('counts doctors, duty and consented patients; lists consented consultations', async () => {
    const h = await createHospital();
    await createDoctor(h, { onDuty: true });
    await createDoctor(h, { verified: false });
    const p = await createPatient();
    await api().post('/api/v1/me/consents').set(bearer(p.token)).send({ hospitalId: h.hospitalId, scope: 'ENCOUNTERS_ONLY' }).expect(201);
    const enc = await api().post('/api/v1/encounters').set(bearer(p.token)).send({}).expect(201);
    await prisma.encounter.update({ where: { id: enc.body.id }, data: { hospitalId: h.hospitalId, triageLevel: 'YELLOW', status: 'AWAITING_DOCTOR' } });

    const d = await api().get(`/api/v1/hospitals/${h.hospitalId}/dashboard`).set(bearer(h.adminToken)).expect(200);
    expect(d.body).toMatchObject({ doctorsTotal: 2, doctorsOnDuty: 1, doctorsPendingVerification: 1, consentedPatients: 1 });
    expect(d.body.activeByTriage.YELLOW).toBe(1);

    const list = await api().get(`/api/v1/hospitals/${h.hospitalId}/encounters`).set(bearer(h.adminToken)).expect(200);
    expect(list.body.map((e: { id: string }) => e.id)).toContain(enc.body.id);
  });
});

describe('your own account', () => {
  it('updates your name and phone; lists the hospitals you’ve let see your records', async () => {
    const p = await createPatient();
    const phone = `+23480${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    const res = await api().patch('/api/v1/me').set(bearer(p.token)).send({ firstName: 'Adaeze', phone }).expect(200);
    expect(res.body).toMatchObject({ firstName: 'Adaeze', phone });
    await api().patch('/api/v1/me').set(bearer(p.token)).send({ phone: '08031234567' }).expect(400);

    await api().post('/api/v1/me/consents').set(bearer(p.token)).send({ hospitalId: hospital.hospitalId, scope: 'FULL_RECORD' }).expect(201);
    const consents = await api().get('/api/v1/me/consents').set(bearer(p.token)).expect(200);
    expect(consents.body).toEqual([expect.objectContaining({ hospitalId: hospital.hospitalId, scope: 'FULL_RECORD', revokedAt: null })]);
  });

  it('consent can only go to a verified hospital, and only your own consent can be withdrawn', async () => {
    const p = await createPatient();
    const pending = await createHospital(false);
    await api().post('/api/v1/me/consents').set(bearer(p.token)).send({ hospitalId: pending.hospitalId, scope: 'FULL_RECORD' }).expect(404);
    const other = await createPatient();
    const theirs = await api().post('/api/v1/me/consents').set(bearer(other.token)).send({ hospitalId: hospital.hospitalId, scope: 'FULL_RECORD' }).expect(201);
    await api().delete(`/api/v1/me/consents/${theirs.body.id}`).set(bearer(p.token)).expect(404);
  });

  it('downloads a readable copy of your data with messages decrypted and no secrets', async () => {
    const p = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(p.token)).send({}).expect(201);
    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(p.token)).send({ text: 'I have had a cough for a week', idempotencyKey: crypto.randomUUID() }).expect(200);
    const res = await api().get('/api/v1/me/export').set(bearer(p.token)).expect(200);
    expect(res.body.account.id).toBe(p.id);
    const raw = JSON.stringify(res.body);
    expect(raw).toContain('I have had a cough for a week');
    expect(raw).not.toMatch(/passwordHash|mfaSecretEnc|\$argon2/);
    expect(res.body.encounters[0].messages.some((m: { from: string }) => m.from === 'PATIENT')).toBe(true);
  });
});
