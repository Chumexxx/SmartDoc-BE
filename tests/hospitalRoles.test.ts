import { describe, expect, it } from 'vitest';
import { api, bearer, createHospital, loginWithMfa, PASSWORD, uniqueEmail } from './helpers.js';
import { sentEmails } from '../src/integrations/email.js';
import { prisma } from '../src/lib/prisma.js';

/** One platform role (HOSPITAL); what someone can do in a hospital comes from their membership there. */
describe('hospital managers and staff share one role', () => {
  it('staff can monitor, only managers can manage', async () => {
    const h = await createHospital();
    const email = uniqueEmail('nurse');
    await api().post(`/api/v1/hospitals/${h.hospitalId}/invites`).set(bearer(h.adminToken)).send({ email, firstName: 'Ifeoma', lastName: 'Nwosu', role: 'STAFF' }).expect(201);
    const token = [...sentEmails].reverse().find((m) => m.to === email)!.text.match(/\/invite\/([A-Za-z0-9_-]+)/)![1]!;
    await api().post(`/api/v1/auth/invites/${token}/accept`).send({ password: PASSWORD, acceptTerms: true }).expect(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { email } })).role).toBe('HOSPITAL');
    const staff = await loginWithMfa(email);

    await api().get(`/api/v1/hospitals/${h.hospitalId}/dashboard`).set(bearer(staff.token)).expect(200);
    await api().get(`/api/v1/hospitals/${h.hospitalId}/patients`).set(bearer(staff.token)).expect(200);
    await api().post(`/api/v1/hospitals/${h.hospitalId}/invites`).set(bearer(staff.token)).send({ email: uniqueEmail('x'), firstName: 'A', lastName: 'B', role: 'DOCTOR' }).expect(404);
    await api().patch(`/api/v1/hospitals/${h.hospitalId}`).set(bearer(staff.token)).send({ consultationFeeKobo: 1 }).expect(404);
    await api().get(`/api/v1/hospitals/${h.hospitalId}/audit`).set(bearer(staff.token)).expect(404);
    await api().patch(`/api/v1/hospitals/${h.hospitalId}`).set(bearer(h.adminToken)).send({ consultationFeeKobo: 250000 }).expect(200);
  });

  it('a hospital user cannot act on another hospital', async () => {
    const a = await createHospital();
    const b = await createHospital();
    await api().get(`/api/v1/hospitals/${b.hospitalId}/dashboard`).set(bearer(a.adminToken)).expect(404);
  });
});
