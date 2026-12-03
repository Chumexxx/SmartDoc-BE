import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createDoctor, createHospital, createPatient, uniqueEmail } from './helpers.js';
import { env } from '../src/config/env.js';
import { prisma } from '../src/database/prisma.js';
import { sentSms } from '../src/integrations/sms.js';
import { sentWhatsApp } from '../src/integrations/whatsapp.js';
import { identityVerifier, setIdentityVerifier, type Provider, type VerifiedIdentity } from '../src/integrations/identity.js';

/** Stand-in for Google and Apple: the "token" is a JSON description of who signed in. */
const fakeToken = (who: Partial<VerifiedIdentity> & { sub: string }) => `fake.${Buffer.from(JSON.stringify(who)).toString('base64url')}`;
const original = identityVerifier();
const saved = { google: env.GOOGLE_CLIENT_IDS, apple: env.APPLE_CLIENT_IDS };

beforeAll(() => {
  env.GOOGLE_CLIENT_IDS = ['web-client-id'];
  env.APPLE_CLIENT_IDS = ['ng.smartdoc.app'];
  setIdentityVerifier({
    async verify(_provider: Provider, token: string) {
      if (!token.startsWith('fake.')) throw new Error('bad token');
      const who = JSON.parse(Buffer.from(token.slice(5), 'base64url').toString()) as Partial<VerifiedIdentity> & { sub: string };
      return { email: null, emailVerified: false, firstName: null, lastName: null, ...who };
    },
  });
});
afterAll(() => {
  env.GOOGLE_CLIENT_IDS = saved.google;
  env.APPLE_CLIENT_IDS = saved.apple;
  setIdentityVerifier(original);
});

const phone = () => `+23481${randomInt(10_000_000, 99_999_999)}`;
const oauth = (provider: Provider, body: object) => api().post(`/api/v1/auth/oauth/${provider}`).send(body);

describe('signing in without a password (patients)', () => {
  it('tells the apps which methods are on', async () => {
    const res = await api().get('/api/v1/auth/options').expect(200);
    expect(res.body).toMatchObject({ google: true, apple: true, phone: true });
  });

  it('Google: a new patient accepts the terms once, then signs straight in', async () => {
    const sub = randomUUID();
    const email = uniqueEmail('google');
    const token = fakeToken({ sub, email, emailVerified: true, firstName: 'Kemi', lastName: 'Ade' });
    const first = await oauth('google', { idToken: token }).expect(400);
    expect(first.body.error.details.code).toBe('TERMS_REQUIRED');

    const created = await oauth('google', { idToken: token, acceptTerms: true }).expect(200);
    expect(created.body).toMatchObject({ mfaRequired: false, user: { role: 'PATIENT', email, firstName: 'Kemi' } });
    const again = await oauth('google', { idToken: token }).expect(200);
    expect(again.body.user.id).toBe(created.body.user.id);
  });

  it('Google: an existing patient with the same verified email is linked, not duplicated', async () => {
    const p = await createPatient();
    const res = await oauth('google', { idToken: fakeToken({ sub: randomUUID(), email: p.email, emailVerified: true }) }).expect(200);
    expect(res.body.user.id).toBe(p.id);
  });

  it("staff can't use social sign-in: they need their password and two-step verification", async () => {
    const hospital = await createHospital();
    const doctor = await createDoctor(hospital);
    const res = await oauth('google', { idToken: fakeToken({ sub: randomUUID(), email: doctor.email, emailVerified: true }), acceptTerms: true }).expect(403);
    expect(res.body.error.message).toMatch(/email and password/);
  });

  it('Apple: the name comes from the app (Apple only shares it once)', async () => {
    const res = await oauth('apple', { idToken: fakeToken({ sub: randomUUID(), email: uniqueEmail('apple'), emailVerified: true }), acceptTerms: true, firstName: 'Tunde', lastName: 'Bello' }).expect(200);
    expect(res.body.user).toMatchObject({ firstName: 'Tunde', lastName: 'Bello', role: 'PATIENT' });
  });

  it('a forged or expired token is refused', async () => {
    await oauth('google', { idToken: 'not-a-real-google-token-at-all', acceptTerms: true }).expect(401);
  });

  it('phone: a WhatsApp patient gets the code on WhatsApp and signs in with it', async () => {
    const number = phone();
    const user = await prisma.user.create({ data: { phone: number, role: 'PATIENT', status: 'ACTIVE', firstName: 'Ngozi', lastName: '', whatsappOptInAt: new Date(), whatsappLastInboundAt: new Date(), patientProfile: { create: { dataProcessingConsentAt: new Date() } } } });
    const before = sentWhatsApp.length;
    await api().post('/api/v1/auth/phone/start').send({ phone: number }).expect(200);
    const sent = sentWhatsApp.slice(before).find((m) => m.to === number)!.msg;
    expect(sent).toMatchObject({ kind: 'template', name: 'smartdoc_sign_in_code' });
    const code = (sent as { params: string[] }).params[0]!;

    await api().post('/api/v1/auth/phone/verify').send({ phone: number, code: code === '000000' ? '111111' : '000000' }).expect(400);
    const ok = await api().post('/api/v1/auth/phone/verify').send({ phone: number, code }).expect(200);
    expect(ok.body.user.id).toBe(user.id);

    // Then they can connect Google, which also gives their account an email.
    const email = uniqueEmail('linked');
    const linked = await api().post('/api/v1/auth/link/google').set(bearer(ok.body.accessToken)).send({ idToken: fakeToken({ sub: randomUUID(), email, emailVerified: true }) }).expect(200);
    expect(linked.body.email).toBe(email);
  });

  it('phone: other patients get the code by SMS; unknown numbers get the same answer and nothing is sent', async () => {
    const number = phone();
    await createPatient({ phone: number });
    const before = sentSms.length;
    const a = await api().post('/api/v1/auth/phone/start').send({ phone: number }).expect(200);
    expect(sentSms.slice(before).some((s) => s.to === number && /sign-in code/.test(s.text))).toBe(true);

    const unknown = phone();
    const b = await api().post('/api/v1/auth/phone/start').send({ phone: unknown }).expect(200);
    expect(b.body.message).toBe(a.body.message);
    expect(sentSms.some((s) => s.to === unknown)).toBe(false);
  });
});
