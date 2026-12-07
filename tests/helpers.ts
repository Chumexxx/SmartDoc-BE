import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { authenticator } from 'otplib';
import { createApp } from '../src/app.js';
import { prisma } from '../src/database/prisma.js';
import { sentEmails } from '../src/integrations/email.js';
import { hashPassword } from '../src/services/password.service.js';

export const app = createApp();
export const api = () => request(app);
export const PASSWORD = 'Str0ng!Passw0rd';

export const uniqueEmail = (prefix: string) => `${prefix}.${randomUUID().slice(0, 8)}@test.smartdoc.ng`;

export function lastCodeFor(email: string): string {
  const msg = [...sentEmails].reverse().find((m) => m.to === email && /\b\d{6}\b/.test(m.text));
  if (!msg) throw new Error(`No code emailed to ${email}`);
  return msg.text.match(/\b(\d{6})\b/)![1]!;
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

export async function login(email: string, password = PASSWORD) {
  const res = await api().post('/api/v1/auth/login').send({ email, password });
  if (res.status !== 200) throw new Error(`login failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { mfaRequired: boolean; accessToken?: string; refreshToken?: string; mfaToken?: string; user?: { id: string } };
}

/** Patient registered through the public API and verified with the emailed code. */
export async function createPatient(overrides: { phone?: string } = {}) {
  const email = uniqueEmail('patient');
  const reg = await api()
    .post('/api/v1/auth/register/patient')
    .send({ email, password: PASSWORD, firstName: 'Ada', lastName: 'Eze', acceptDataProcessing: true, ...overrides });
  if (reg.status !== 201) throw new Error(`register failed ${reg.status} ${JSON.stringify(reg.body)}`);
  await api().post('/api/v1/auth/verify-email').send({ email, code: lastCodeFor(email) }).expect(200);
  const s = await login(email);
  return { email, token: s.accessToken!, refreshToken: s.refreshToken!, id: s.user!.id };
}

/** Logs in an MFA-role user, enrolling an authenticator if needed, and returns a full-privilege token. */
export async function loginWithMfa(email: string) {
  const first = await login(email);
  if (first.mfaRequired) throw new Error('use enrolled secret');
  const setup = await api().post('/api/v1/auth/mfa/setup').set(bearer(first.accessToken!)).expect(200);
  const secret = setup.body.secret as string;
  const enabled = await api().post('/api/v1/auth/mfa/enable').set(bearer(first.accessToken!)).send({ code: authenticator.generate(secret) }).expect(200);
  return { token: enabled.body.accessToken as string, secret, id: enabled.body.user.id as string };
}

/** A facility in SmartDoc's copy of the national Health Facility Registry, for a test hospital to register as. */
export async function createRegistryFacility(over: { email?: string; operationalStatus?: string } = {}) {
  return prisma.facilityRegistryEntry.create({
    data: { facilityCode: `TEST/${randomUUID().slice(0, 8).toUpperCase()}`, name: `Test Hospital ${randomUUID().slice(0, 12)}`, state: 'Lagos', lga: 'Ikeja', ownership: 'Private', facilityLevel: 'Secondary', operationalStatus: 'Operational', ...over },
  });
}

export async function createHospital(verified = true) {
  const adminEmail = uniqueEmail('hadmin');
  const facility = await createRegistryFacility();
  const reg = await api()
    .post('/api/v1/auth/register/hospital')
    .send({
      hospital: { facilityCode: facility.facilityCode, email: uniqueEmail('hosp') },
      admin: { email: adminEmail, password: PASSWORD, firstName: 'Bola', lastName: 'Ade' },
      acceptTerms: true,
    });
  if (reg.status !== 201) throw new Error(`hospital register failed ${JSON.stringify(reg.body)}`);
  await api().post('/api/v1/auth/verify-email').send({ email: adminEmail, code: lastCodeFor(adminEmail) }).expect(200);
  const admin = await prisma.user.findUniqueOrThrow({ where: { email: adminEmail }, include: { memberships: true } });
  const hospitalId = admin.memberships[0]!.hospitalId;
  if (verified) await prisma.hospital.update({ where: { id: hospitalId }, data: { verificationStatus: 'VERIFIED', consultationFeeKobo: 300000 } });
  const session = await loginWithMfa(adminEmail);
  return { hospitalId, adminEmail, adminToken: session.token, adminId: admin.id, adminSecret: session.secret };
}

/** Doctor who joined via the hospital's invite link. */
export async function createDoctor(hospital: { hospitalId: string; adminToken: string }, opts: { verified?: boolean; onDuty?: boolean; phone?: string } = {}) {
  const email = uniqueEmail('doctor');
  await api().post(`/api/v1/hospitals/${hospital.hospitalId}/invites`).set(bearer(hospital.adminToken)).send({ email, firstName: 'Musa', lastName: 'Bello', role: 'DOCTOR' }).expect(201);
  const inviteMail = [...sentEmails].reverse().find((m) => m.to === email)!;
  const token = inviteMail.text.match(/\/invite\/([A-Za-z0-9_-]+)/)![1]!;
  await api()
    .post(`/api/v1/auth/invites/${token}/accept`)
    .send({ password: PASSWORD, mdcnLicenseNumber: `MDCN/${randomUUID().slice(0, 6)}`, acceptTerms: true, ...(opts.phone ? { phone: opts.phone } : {}) })
    .expect(200);
  const session = await loginWithMfa(email);
  if (opts.verified !== false) {
    await api().post(`/api/v1/hospitals/${hospital.hospitalId}/doctors/${session.id}/verification`).set(bearer(hospital.adminToken)).send({ decision: 'VERIFIED' }).expect(200);
  }
  if (opts.onDuty) await api().post('/api/v1/doctors/me/duty').set(bearer(session.token)).send({ onDuty: true }).expect(200);
  return { email, token: session.token, id: session.id, secret: session.secret };
}

export async function createPlatformAdmin(role: 'ADMIN' | 'SUPER_ADMIN' = 'ADMIN') {
  const email = uniqueEmail(role === 'SUPER_ADMIN' ? 'super' : 'admin');
  await prisma.user.create({
    data: { email, firstName: 'Root', lastName: 'Admin', role, status: 'ACTIVE', emailVerifiedAt: new Date(), passwordHash: await hashPassword(PASSWORD) },
  });
  return { email, ...(await loginWithMfa(email)) };
}
