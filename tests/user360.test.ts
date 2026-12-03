import { describe, expect, it } from 'vitest';
import { api, bearer, createPatient, createPlatformAdmin } from './helpers.js';

describe('User 360 (admins)', () => {
  it('shows sign-in, activity, support and the audit trail by and about the person, without clinical content', async () => {
    const patient = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'my secret symptom detail' }).expect(200);
    await api().post('/api/v1/support/tickets').set(bearer(patient.token)).send({ category: 'ACCOUNT', subject: 'Cannot change my phone', message: 'Please help me change my phone number' });

    const admin = await createPlatformAdmin();
    await api().get(`/api/v1/admin/users/${patient.id}/overview`).set(bearer(admin.token)).expect(200);
    const res = await api().get(`/api/v1/admin/users/${patient.id}/overview`).set(bearer(admin.token)).expect(200);

    expect(res.body.signIn).toMatchObject({ password: true, google: false, emailVerified: true, twoStep: false });
    expect(Object.values(res.body.patient.consultationsByStatus as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(1);
    expect(res.body.patient.consultationsByChannel).toEqual({ WEB: 1 });
    expect(res.body.audit.by.map((a: { action: string }) => a.action)).toEqual(expect.arrayContaining(['auth.login', 'encounter.create']));
    // The admin's own look is in the trail about this person, with the admin's name.
    expect(res.body.audit.about).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'admin.user.overview', actor: expect.objectContaining({ id: admin.id }) })]));
    expect(JSON.stringify(res.body)).not.toContain('secret symptom');

    await api().get(`/api/v1/admin/users/${patient.id}/overview`).set(bearer(patient.token)).expect(403);
  });
});
