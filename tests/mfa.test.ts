import { describe, expect, it } from 'vitest';
import { authenticator } from 'otplib';
import { api, bearer, createPatient, createPlatformAdmin, login, PASSWORD } from './helpers.js';
import { prisma } from '../src/core/database/prisma.js';
import { env } from '../src/config/env.js';
import { sentEmails } from '../src/integrations/email.js';

/** Code for the NEXT 30-second step: accepted (one step of drift) and always later than a code used just now. */
const nextCode = (secret: string) => authenticator.clone({ epoch: Date.now() + 30_000 }).generate(secret);

/** A patient with two-step verification on. */
async function enrolled() {
  const p = await createPatient();
  const setup = await api().post('/api/v1/auth/mfa/setup').set(bearer(p.token)).expect(200);
  const on = await api().post('/api/v1/auth/mfa/enable').set(bearer(p.token)).send({ code: authenticator.generate(setup.body.secret) }).expect(200);
  return { ...p, secret: setup.body.secret as string, recoveryCodes: on.body.recoveryCodes as string[], token: on.body.accessToken as string };
}
const step1 = async (email: string) => (await login(email)).mfaToken!;

describe('two-step verification', () => {
  it('is optional by default, and recommended for staff and admins', async () => {
    const admin = await prisma.user.create({ data: { email: `opt.${Date.now()}@test.smartdoc.ng`, firstName: 'O', lastName: 'P', role: 'ADMIN', status: 'ACTIVE', emailVerifiedAt: new Date(), passwordHash: (await prisma.user.findFirstOrThrow({ where: { passwordHash: { not: null } } })).passwordHash } });
    const s = await login(admin.email);
    expect(s.mfaRequired).toBe(false);
    await api().get('/api/v1/admin/stats').set(bearer(s.accessToken!)).expect(200);
    const status = await api().get('/api/v1/auth/mfa').set(bearer(s.accessToken!)).expect(200);
    expect(status.body).toMatchObject({ enabled: false, required: false, recommended: true });
    const p = await createPatient();
    expect((await api().get('/api/v1/me').set(bearer(p.token)).expect(200)).body.mfaRecommended).toBe(false);
  });

  it('turning it on returns ten one-time recovery codes', async () => {
    const u = await enrolled();
    expect(u.recoveryCodes).toHaveLength(10);
    expect(new Set(u.recoveryCodes).size).toBe(10);
    expect(u.recoveryCodes[0]).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    const status = await api().get('/api/v1/auth/mfa').set(bearer(u.token)).expect(200);
    expect(status.body).toMatchObject({ enabled: true, recoveryCodesLeft: 10 });
    const stored = await prisma.mfaRecoveryCode.findMany({ where: { userId: u.id } });
    expect(stored.some((c) => c.codeHash.includes(u.recoveryCodes[0]!.replace('-', '')))).toBe(false); // hashed, not plain
  });

  it('an authenticator code works only once', async () => {
    const u = await enrolled();
    const code = nextCode(u.secret);
    await api().post('/api/v1/auth/login/mfa').send({ mfaToken: await step1(u.email), code }).expect(200);
    const replay = await api().post('/api/v1/auth/login/mfa').send({ mfaToken: await step1(u.email), code }).expect(400);
    expect(replay.body.error.message).toMatch(/already been used/);
  });

  it('a recovery code signs you in once, and the user is told', async () => {
    const u = await enrolled();
    const [code] = u.recoveryCodes;
    const ok = await api().post('/api/v1/auth/login/mfa').send({ mfaToken: await step1(u.email), recoveryCode: code!.toLowerCase() }).expect(200);
    expect(ok.body.recoveryCodesLeft).toBe(9);
    expect(sentEmails.some((m) => m.to === u.email && /recovery code was used/i.test(m.subject))).toBe(true);
    await api().post('/api/v1/auth/login/mfa').send({ mfaToken: await step1(u.email), recoveryCode: code }).expect(400);
    await api().post('/api/v1/auth/login/mfa').send({ mfaToken: await step1(u.email) }).expect(400); // neither factor
  });

  it('locks the account after five wrong codes', async () => {
    const u = await enrolled();
    const token = await step1(u.email);
    for (let i = 0; i < 5; i++) await api().post('/api/v1/auth/login/mfa').send({ mfaToken: token, code: '000000' }).expect(400);
    await api().post('/api/v1/auth/login/mfa').send({ mfaToken: token, recoveryCode: u.recoveryCodes[0] }).expect(429);
  });

  it('new recovery codes need your password and a code, and replace the old ones', async () => {
    const u = await enrolled();
    await api().post('/api/v1/auth/mfa/recovery-codes').set(bearer(u.token)).send({ password: 'wrong', recoveryCode: u.recoveryCodes[0] }).expect(400);
    const fresh = await api().post('/api/v1/auth/mfa/recovery-codes').set(bearer(u.token)).send({ password: PASSWORD, code: nextCode(u.secret) }).expect(200);
    expect(fresh.body.recoveryCodes).toHaveLength(10);
    await api().post('/api/v1/auth/login/mfa').send({ mfaToken: await step1(u.email), recoveryCode: u.recoveryCodes[1] }).expect(400);
    await api().post('/api/v1/auth/login/mfa').send({ mfaToken: await step1(u.email), recoveryCode: fresh.body.recoveryCodes[0] }).expect(200);
  });

  it('moves to a new authenticator; the old one stops working', async () => {
    const u = await enrolled();
    const start = await api().post('/api/v1/auth/mfa/change/start').set(bearer(u.token)).send({ password: PASSWORD, recoveryCode: u.recoveryCodes[0] }).expect(200);
    const newSecret = start.body.secret as string;
    await api().post('/api/v1/auth/mfa/change/confirm').set(bearer(u.token)).send({ code: '123456' }).expect(400);
    await api().post('/api/v1/auth/mfa/change/confirm').set(bearer(u.token)).send({ code: authenticator.generate(newSecret) }).expect(200);
    await api().post('/api/v1/auth/login/mfa').send({ mfaToken: await step1(u.email), code: nextCode(u.secret) }).expect(400);
    await api().post('/api/v1/auth/login/mfa').send({ mfaToken: await step1(u.email), code: nextCode(newSecret) }).expect(200);
    expect(sentEmails.some((m) => m.to === u.email && /authenticator was changed/i.test(m.subject))).toBe(true);
  });

  it('can be turned off with your password and a code, unless your role requires it', async () => {
    const u = await enrolled();
    await api().post('/api/v1/auth/mfa/disable').set(bearer(u.token)).send({ password: PASSWORD }).expect(400);
    await api().post('/api/v1/auth/mfa/disable').set(bearer(u.token)).send({ password: PASSWORD, recoveryCode: u.recoveryCodes[0] }).expect(200);
    const s = await login(u.email);
    expect(s.mfaRequired).toBe(false);
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: u.id } })).toBe(0);

    const admin = await createPlatformAdmin('ADMIN');
    const before = env.MFA_REQUIRED_ROLES;
    env.MFA_REQUIRED_ROLES = ['ADMIN'];
    try {
      await api().post('/api/v1/auth/mfa/disable').set(bearer(admin.token)).send({ password: PASSWORD, code: nextCode(admin.secret) }).expect(403);
    } finally {
      env.MFA_REQUIRED_ROLES = before;
    }
  });

  it('an admin reset also removes recovery codes', async () => {
    const u = await enrolled();
    const admin = await createPlatformAdmin('ADMIN');
    await api().post(`/api/v1/admin/users/${u.id}/reset-mfa`).set(bearer(admin.token)).send({ reason: 'Lost phone, verified by call' }).expect(200);
    expect(await prisma.mfaRecoveryCode.count({ where: { userId: u.id } })).toBe(0);
    expect((await login(u.email)).mfaRequired).toBe(false);
  });
});
