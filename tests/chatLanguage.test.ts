import { describe, expect, it } from 'vitest';
import { api, bearer, createPatient } from './helpers.js';
import { prisma } from '../src/database/prisma.js';
import { buildPatientContext } from '../src/services/ai.service.js';

describe('choosing the language the assistant replies in', () => {
  it('the patient picks it in the chat; it sticks even if they type in English, and becomes their default', async () => {
    const patient = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
    const res = await api().post(`/api/v1/encounters/${enc.body.id}/language`).set(bearer(patient.token)).send({ language: 'yo' }).expect(200);
    expect(res.body).toEqual({ ok: true, language: 'yo' });

    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'I have had a headache since yesterday' }).expect(200);
    const e = await prisma.encounter.findUniqueOrThrow({ where: { id: enc.body.id } });
    expect(e.language).toBe('yo');
    expect(e.languageChosenAt).toBeTruthy();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: patient.id } })).preferredLanguage).toBe('yo');

    // The assistant is told to keep to the chosen language.
    expect(await buildPatientContext(patient.id, 'yo', true)).toMatch(/always reply in Yoruba/);

    const other = await createPatient();
    const denied = await api().post(`/api/v1/encounters/${enc.body.id}/language`).set(bearer(other.token)).send({ language: 'ha' });
    expect([403, 404]).toContain(denied.status);
  });

  it('without a choice, the assistant follows the language the patient writes in', async () => {
    const patient = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({ language: 'yo' }).expect(201);
    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'I have had a headache since yesterday' }).expect(200);
    expect((await prisma.encounter.findUniqueOrThrow({ where: { id: enc.body.id } })).language).toBe('en');
  });
});
