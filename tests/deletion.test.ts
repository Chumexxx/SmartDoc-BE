import { describe, expect, it } from 'vitest';
import { authenticator } from 'otplib';
import { api, bearer, createDoctor, createHospital, createPatient, createPlatformAdmin, loginWithMfa, PASSWORD, uniqueEmail } from './helpers.js';
import { prisma } from '../src/core/database/prisma.js';
import { sentEmails } from '../src/integrations/email.js';

const inviteToken = (email: string) => [...sentEmails].reverse().find((m) => m.to === email)!.text.match(/\/invite\/([A-Za-z0-9_-]+)/)![1]!;
/** Code for the next 30-second step: accepted, and always later than one used just now (codes are single-use). */
const nextCode = (secret: string) => authenticator.clone({ epoch: Date.now() + 30_000 }).generate(secret);
const del = (token: string, body: Record<string, unknown>) => api().post('/api/v1/me/delete-account').set(bearer(token)).send(body);

async function consult(patient: { token: string }, doctor: { token: string }) {
  const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
  await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'I have chest pain' }).expect(200);
  await api().post(`/api/v1/clinical/encounters/${enc.body.id}/accept`).set(bearer(doctor.token)).expect(200);
  return enc.body.id as string;
}

describe('deleting your own account', () => {
  it('a patient confirms with DELETE and their password; personal details are erased and sign-in stops', async () => {
    const p = await createPatient();
    const preview = await api().get('/api/v1/me/delete-account').set(bearer(p.token)).expect(200);
    expect(preview.body).toMatchObject({ canDelete: true, needsSecondFactor: false, soleAdminOf: [] });
    await del(p.token, { password: PASSWORD }).expect(400); // not confirmed
    await del(p.token, { password: 'wrong', confirm: 'DELETE' }).expect(400);
    await del(p.token, { password: PASSWORD, confirm: 'DELETE' }).expect(200);
    const u = await prisma.user.findUniqueOrThrow({ where: { id: p.id } });
    expect(u).toMatchObject({ status: 'DEACTIVATED', firstName: 'Deleted', phone: null, passwordHash: null });
    await api().post('/api/v1/auth/login').send({ email: p.email, password: PASSWORD }).expect(401);
    await api().post('/api/v1/auth/refresh').send({ refreshToken: p.refreshToken }).expect(401);
  });

  it('needs a second factor when two-step verification is on', async () => {
    const p = await createPatient();
    const setup = await api().post('/api/v1/auth/mfa/setup').set(bearer(p.token)).expect(200);
    const on = await api().post('/api/v1/auth/mfa/enable').set(bearer(p.token)).send({ code: authenticator.generate(setup.body.secret) }).expect(200);
    expect((await api().get('/api/v1/me/delete-account').set(bearer(on.body.accessToken)).expect(200)).body.needsSecondFactor).toBe(true);
    await del(on.body.accessToken, { password: PASSWORD, confirm: 'DELETE' }).expect(400);
    await del(on.body.accessToken, { password: PASSWORD, confirm: 'DELETE', recoveryCode: on.body.recoveryCodes[0] }).expect(200);
  });

  it('a doctor leaves every hospital and their open consultations go back to the queue', async () => {
    const h = await createHospital();
    const dr = await createDoctor(h, { onDuty: true });
    const enc = await consult(await createPatient(), dr);
    const r = await del(dr.token, { password: PASSWORD, confirm: 'DELETE', code: nextCode(dr.secret) }).expect(200);
    expect(r.body.requeued).toBe(1);
    expect((await prisma.encounter.findUniqueOrThrow({ where: { id: enc } })).doctorId).toBeNull();
    expect(await prisma.hospitalMembership.count({ where: { userId: dr.id, active: true } })).toBe(0);
  });

  it('the super admin cannot delete their own account from the app', async () => {
    const sa = await createPlatformAdmin('SUPER_ADMIN');
    expect((await api().get('/api/v1/me/delete-account').set(bearer(sa.token)).expect(200)).body.canDelete).toBe(false);
    await del(sa.token, { password: PASSWORD, confirm: 'DELETE', code: nextCode(sa.secret) }).expect(403);
  });
});

describe('hospitals closing their account', () => {
  it('closing ends access for all its doctors (doctors elsewhere carry on), closes its admin login and ends consent', async () => {
    const h = await createHospital();
    const other = await createHospital();
    const onlyHere = await createDoctor(h, { onDuty: true });
    const both = await createDoctor(other, { onDuty: true });
    await api().post(`/api/v1/hospitals/${h.hospitalId}/invites`).set(bearer(h.adminToken)).send({ email: both.email, firstName: 'Musa', lastName: 'Bello', role: 'DOCTOR' }).expect(201);
    await api().post(`/api/v1/auth/invites/${inviteToken(both.email)}/join`).set(bearer(both.token)).expect(200);
    const patient = await createPatient();
    await api().post('/api/v1/me/consents').set(bearer(patient.token)).send({ hospitalId: h.hospitalId, scope: 'FULL_RECORD' }).expect(201);
    const hospital = await prisma.hospital.findUniqueOrThrow({ where: { id: h.hospitalId } });

    await api().post(`/api/v1/hospitals/${h.hospitalId}/close`).set(bearer(h.adminToken)).send({ confirmName: 'Wrong name', password: PASSWORD }).expect(400);
    await api().post(`/api/v1/hospitals/${h.hospitalId}/close`).set(bearer(h.adminToken)).send({ confirmName: hospital.name, password: PASSWORD }).expect(400); // no code
    const r = await api()
      .post(`/api/v1/hospitals/${h.hospitalId}/close`)
      .set(bearer(h.adminToken))
      .send({ confirmName: hospital.name, password: PASSWORD, code: nextCode(h.adminSecret), reason: 'Moving to another platform' })
      .expect(200);
    expect(r.body).toMatchObject({ doctorsRemoved: 2, adminAccountsClosed: 1 });

    expect((await prisma.hospital.findUniqueOrThrow({ where: { id: h.hospitalId } })).closedAt).not.toBeNull();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: h.adminId } })).status).toBe('DEACTIVATED');
    expect(await prisma.consent.count({ where: { hospitalId: h.hospitalId, revokedAt: null } })).toBe(0);
    expect((await api().get('/api/v1/clinical/queue').set(bearer(onlyHere.token)).expect(200)).body).toEqual([]);
    expect((await prisma.doctorProfile.findUniqueOrThrow({ where: { userId: onlyHere.id } })).onDuty).toBe(false);
    expect((await prisma.doctorProfile.findUniqueOrThrow({ where: { userId: both.id } })).onDuty).toBe(true);
    expect(await prisma.hospitalMembership.count({ where: { userId: both.id, active: true } })).toBe(1);
    expect(sentEmails.some((m) => m.to === onlyHere.email && /closed its SmartDoc account/.test(m.subject))).toBe(true);
    const search = await api().get(`/api/v1/hospitals?q=${encodeURIComponent(hospital.name)}`).set(bearer(patient.token)).expect(200);
    expect(search.body).toHaveLength(0);
  });

  it('the last administrator can only delete their account by also closing the hospital', async () => {
    const h = await createHospital();
    const code = nextCode(h.adminSecret);
    const blocked = await del(h.adminToken, { password: PASSWORD, confirm: 'DELETE', code }).expect(409);
    expect(blocked.body.error.code).toBe('SOLE_HOSPITAL_ADMIN');
    expect((await prisma.hospital.findUniqueOrThrow({ where: { id: h.hospitalId } })).closedAt).toBeNull();
    // The refusal happened before the code was checked, so the same code still works once they confirm.
    await del(h.adminToken, { password: PASSWORD, confirm: 'DELETE', code, closeHospitals: true }).expect(200);
    expect((await prisma.hospital.findUniqueOrThrow({ where: { id: h.hospitalId } })).closedAt).not.toBeNull();
  });

  it('with a co-administrator, one administrator can leave without closing the hospital', async () => {
    const h = await createHospital();
    const email = uniqueEmail('co');
    await api().post(`/api/v1/hospitals/${h.hospitalId}/invites`).set(bearer(h.adminToken)).send({ email, firstName: 'Co', lastName: 'Admin', role: 'ADMIN' }).expect(201);
    await api().post(`/api/v1/auth/invites/${inviteToken(email)}/accept`).send({ password: PASSWORD, acceptTerms: true }).expect(200);
    const co = await loginWithMfa(email);
    await del(co.token, { password: PASSWORD, confirm: 'DELETE', code: nextCode(co.secret) }).expect(200);
    expect((await prisma.hospital.findUniqueOrThrow({ where: { id: h.hospitalId } })).closedAt).toBeNull();
  });

  it('SmartDoc can close a hospital, and a closed hospital can’t be re-verified', async () => {
    const h = await createHospital();
    const admin = await createPlatformAdmin('ADMIN');
    await api().post(`/api/v1/admin/hospitals/${h.hospitalId}/close`).set(bearer(admin.token)).send({ reason: 'Registration found to be fraudulent' }).expect(200);
    await api().post(`/api/v1/admin/hospitals/${h.hospitalId}/verification`).set(bearer(admin.token)).send({ decision: 'VERIFIED' }).expect(400);
    await api().post(`/api/v1/admin/hospitals/${h.hospitalId}/close`).set(bearer(admin.token)).send({ reason: 'again' }).expect(409);
  });
});
