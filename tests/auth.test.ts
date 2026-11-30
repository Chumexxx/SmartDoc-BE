import { describe, expect, it, onTestFinished } from 'vitest';
import { authenticator } from 'otplib';
import { api, bearer, createPatient, createHospital, lastCodeFor, login, PASSWORD, uniqueEmail } from './helpers.js';
import { sentEmails } from '../src/integrations/email.js';
import { prisma } from '../src/core/database/prisma.js';
import { env } from '../src/config/env.js';

describe('auth', () => {
  it('registers, verifies and signs in a patient', async () => {
    const p = await createPatient();
    const me = await api().get('/api/v1/me').set(bearer(p.token)).expect(200);
    expect(me.body.role).toBe('PATIENT');
    expect(me.body.emailVerified).toBe(true);
  });

  it('refuses sign-in before email verification', async () => {
    const email = uniqueEmail('unverified');
    await api().post('/api/v1/auth/register/patient').send({ email, password: PASSWORD, firstName: 'A', lastName: 'B', acceptDataProcessing: true }).expect(201);
    const res = await api().post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(400);
    expect(res.body.error.details.code).toBe('EMAIL_NOT_VERIFIED');
  });

  it('does not reveal whether an email is already registered', async () => {
    const p = await createPatient();
    const again = await api().post('/api/v1/auth/register/patient').send({ email: p.email, password: PASSWORD, firstName: 'X', lastName: 'Y', acceptDataProcessing: true });
    expect(again.status).toBe(201);
    expect(sentEmails.at(-1)!.subject).toMatch(/sign-up attempt/i);
  });

  it('requires consent to data processing', async () => {
    const res = await api().post('/api/v1/auth/register/patient').send({ email: uniqueEmail('nc'), password: PASSWORD, firstName: 'A', lastName: 'B' });
    expect(res.status).toBe(400);
  });

  it('rejects weak passwords', async () => {
    const res = await api().post('/api/v1/auth/register/patient').send({ email: uniqueEmail('weak'), password: 'password', firstName: 'A', lastName: 'B', acceptDataProcessing: true });
    expect(res.status).toBe(400);
  });

  it('burns a verification code after 5 wrong guesses', async () => {
    const email = uniqueEmail('otp');
    await api().post('/api/v1/auth/register/patient').send({ email, password: PASSWORD, firstName: 'A', lastName: 'B', acceptDataProcessing: true }).expect(201);
    const real = lastCodeFor(email);
    const wrong = real === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) await api().post('/api/v1/auth/verify-email').send({ email, code: wrong }).expect(400);
    const res = await api().post('/api/v1/auth/verify-email').send({ email, code: real });
    expect(res.status).toBe(400);
  });

  it('locks the account after 5 failed sign-ins', async () => {
    const p = await createPatient();
    for (let i = 0; i < 5; i++) await api().post('/api/v1/auth/login').send({ email: p.email, password: 'Wrong!Passw0rd' }).expect(401);
    const res = await api().post('/api/v1/auth/login').send({ email: p.email, password: PASSWORD });
    expect(res.status).toBe(429);
  });

  it('rotates refresh tokens and revokes the family when an old one is replayed', async () => {
    const p = await createPatient();
    const r1 = await api().post('/api/v1/auth/refresh').send({ refreshToken: p.refreshToken }).expect(200);
    expect(r1.body.refreshToken).not.toBe(p.refreshToken);
    // Replay the original (already-rotated) token: treated as theft.
    await api().post('/api/v1/auth/refresh').send({ refreshToken: p.refreshToken }).expect(401);
    // …and the legitimately rotated token is now dead too.
    await api().post('/api/v1/auth/refresh').send({ refreshToken: r1.body.refreshToken }).expect(401);
  });

  it('web clients get the refresh token as an httpOnly cookie, not in the body', async () => {
    const p = await createPatient();
    const res = await api().post('/api/v1/auth/login').set('X-Client', 'web').send({ email: p.email, password: PASSWORD }).expect(200);
    expect(res.body.refreshToken).toBeUndefined();
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/sd_refresh=.*HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
  });

  it('resets a password with the emailed code and signs out all devices', async () => {
    const p = await createPatient();
    await api().post('/api/v1/auth/password/forgot').send({ email: p.email }).expect(200);
    const code = lastCodeFor(p.email);
    await api().post('/api/v1/auth/password/reset').send({ email: p.email, code, newPassword: 'N3w!Passw0rd!' }).expect(200);
    await api().post('/api/v1/auth/refresh').send({ refreshToken: p.refreshToken }).expect(401);
    const s = await login(p.email, 'N3w!Passw0rd!');
    expect(s.accessToken).toBeTruthy();
  });

  it('once two-step verification is on, sign-in needs the code', async () => {
    const h = await createHospital();
    const step1 = await login(h.adminEmail);
    expect(step1.mfaRequired).toBe(true);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: h.adminEmail } });
    expect(user.mfaEnabledAt).toBeTruthy();
    await api().post('/api/v1/auth/login/mfa').send({ mfaToken: step1.mfaToken, code: '000000' }).expect(400);
  });

  it('where MFA_REQUIRED_ROLES lists a role, a session without MFA can only reach MFA setup', async () => {
    const before = env.MFA_REQUIRED_ROLES;
    env.MFA_REQUIRED_ROLES = ['HOSPITAL'];
    onTestFinished(() => { env.MFA_REQUIRED_ROLES = before; });
    const h = await createHospital();
    // Fresh staff user without MFA
    const email = uniqueEmail('staff');
    await api().post(`/api/v1/hospitals/${h.hospitalId}/invites`).set(bearer(h.adminToken)).send({ email, firstName: 'S', lastName: 'T', role: 'ADMIN' }).expect(201);
    const token = [...sentEmails].reverse().find((m) => m.to === email)!.text.match(/\/invite\/([A-Za-z0-9_-]+)/)![1]!;
    await api().post(`/api/v1/auth/invites/${token}/accept`).send({ password: PASSWORD, acceptTerms: true }).expect(200);
    const s = await login(email);
    expect(s.mfaRequired).toBe(false);
    const blocked = await api().get(`/api/v1/hospitals/${h.hospitalId}/dashboard`).set(bearer(s.accessToken!));
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('MFA_REQUIRED');
    const setup = await api().post('/api/v1/auth/mfa/setup').set(bearer(s.accessToken!)).expect(200);
    const enabled = await api().post('/api/v1/auth/mfa/enable').set(bearer(s.accessToken!)).send({ code: authenticator.generate(setup.body.secret) }).expect(200);
    await api().get(`/api/v1/hospitals/${h.hospitalId}/dashboard`).set(bearer(enabled.body.accessToken)).expect(200);
  });

  it('invite links work once', async () => {
    const h = await createHospital();
    const email = uniqueEmail('once');
    await api().post(`/api/v1/hospitals/${h.hospitalId}/invites`).set(bearer(h.adminToken)).send({ email, firstName: 'O', lastName: 'N', role: 'ADMIN' }).expect(201);
    const token = [...sentEmails].reverse().find((m) => m.to === email)!.text.match(/\/invite\/([A-Za-z0-9_-]+)/)![1]!;
    await api().post(`/api/v1/auth/invites/${token}/accept`).send({ password: PASSWORD, acceptTerms: true }).expect(200);
    await api().post(`/api/v1/auth/invites/${token}/accept`).send({ password: PASSWORD, acceptTerms: true }).expect(404);
  });
});
