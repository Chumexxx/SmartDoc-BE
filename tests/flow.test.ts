import { describe, expect, it } from 'vitest';
import { api, bearer, createDoctor, createHospital, createPatient } from './helpers.js';
import { prisma } from '../src/database/prisma.js';
import { escalateOverdueHandoffs } from '../src/services/handoffs.service.js';
import { sentSms } from '../src/integrations/sms.js';
import { env } from '../src/config/env.js';
import { hmacSha512Hex } from '../src/security/crypto.js';

describe('AI intake → triage → doctor handoff', () => {
  it('a Pidgin red-flag message triggers an emergency, pages doctors, and a doctor takes over without payment', async () => {
    const hospital = await createHospital();
    const doctor = await createDoctor(hospital, { onDuty: true, phone: `+23480${String(Date.now()).slice(-8)}` });
    const patient = await createPatient();

    const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({ language: 'pcm' }).expect(201);
    expect(enc.body.status).toBe('AI_INTAKE');

    const smsBefore = sentSms.length;
    const sent = await api()
      .post(`/api/v1/encounters/${enc.body.id}/messages`)
      .set(bearer(patient.token))
      .send({ text: 'My chest dey pain me well well and breath dey cut', idempotencyKey: 'msg-0001' })
      .expect(200);
    expect(sent.body.emergency).toBe(true);
    expect(sent.body.triageLevel).toBe('RED');

    const messages = await api().get(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).expect(200);
    const system = messages.body.find((m: { senderType: string; text: string }) => m.senderType === 'SYSTEM' && /112/.test(m.text));
    expect(system).toBeTruthy();
    expect(sentSms.length).toBeGreaterThan(smsBefore); // on-duty doctor paged by SMS
    expect(sentSms.at(-1)!.text).not.toMatch(/chest/i); // no clinical detail in SMS

    // Retrying the same message (e.g. offline outbox) does not duplicate it
    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'My chest dey pain me well well and breath dey cut', idempotencyKey: 'msg-0001' }).expect(200);
    expect(await prisma.message.count({ where: { encounterId: enc.body.id, senderType: 'PATIENT' } })).toBe(1);

    const queue = await api().get('/api/v1/clinical/queue').set(bearer(doctor.token)).expect(200);
    const item = queue.body.find((q: { encounterId: string }) => q.encounterId === enc.body.id);
    expect(item.triageLevel).toBe('RED');

    // Before accepting, the doctor may view the waiting case (to decide), but not post in it
    await api().get(`/api/v1/encounters/${enc.body.id}`).set(bearer(doctor.token)).expect(200);
    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(doctor.token)).send({ text: 'hello' }).expect(403);

    const accepted = await api().post(`/api/v1/clinical/encounters/${enc.body.id}/accept`).set(bearer(doctor.token)).expect(200);
    expect(accepted.body.status).toBe('WITH_DOCTOR'); // emergencies are never held for payment

    const second = await createDoctor(hospital, { onDuty: true });
    await api().post(`/api/v1/clinical/encounters/${enc.body.id}/accept`).set(bearer(second.token)).expect(404);

    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(doctor.token)).send({ text: 'I am Dr Bello. Are you at the hospital?' }).expect(200);
    const afterDoctor = await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'Not yet, I am on the way' }).expect(200);
    expect(afterDoctor.body.aiMessage).toBeNull(); // the AI steps back once a doctor has joined

    const summary = await api().get(`/api/v1/clinical/encounters/${enc.body.id}/summary`).set(bearer(doctor.token)).expect(200);
    expect(summary.body.triageHistory.some((t: { level: string }) => t.level === 'RED')).toBe(true);

    const rx = await api()
      .post(`/api/v1/clinical/encounters/${enc.body.id}/prescriptions`)
      .set(bearer(doctor.token))
      .send({ items: [{ drugName: 'Aspirin', strength: '300mg', dose: '1 tablet', frequency: 'once, now' }] })
      .expect(201);
    const pdf = await api().get(`/api/v1/clinical/prescriptions/${rx.body.id}/pdf`).set(bearer(patient.token)).expect(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');

    // Calls need LiveKit keys; without them the API says so clearly.
    const call = await api().post(`/api/v1/clinical/encounters/${enc.body.id}/calls`).set(bearer(patient.token)).send({ type: 'VIDEO' });
    expect(call.status).toBe(503);

    // Everything above left an audit trail tied to this patient
    expect(await prisma.auditLog.count({ where: { patientId: patient.id } })).toBeGreaterThan(5);
  });

  it('a routine case is handed off after history-taking and opens once the fee is paid', async () => {
    const hospital = await createHospital();
    const doctor = await createDoctor(hospital, { onDuty: true });
    const patient = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);

    const r1 = await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'I have had a headache and fever for three days' }).expect(200);
    expect(r1.body.aiMessage.text).toBeTruthy();
    expect(r1.body.emergency).toBe(false);
    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'It started on Monday, about 6 out of 10' }).expect(200);
    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'I took paracetamol, no other illness' }).expect(200);

    const detail = await api().get(`/api/v1/encounters/${enc.body.id}`).set(bearer(patient.token)).expect(200);
    expect(detail.body.status).toBe('AWAITING_DOCTOR');

    const accepted = await api().post(`/api/v1/clinical/encounters/${enc.body.id}/accept`).set(bearer(doctor.token)).expect(200);
    expect(accepted.body.status).toBe('AWAITING_PAYMENT');
    expect(accepted.body.feeKobo).toBe(300000);
    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(doctor.token)).send({ text: 'hi' }).expect(403);

    const pay = await api().post(`/api/v1/payments/encounters/${enc.body.id}`).set(bearer(patient.token)).send({}).expect(200);
    expect(pay.body.amountKobo).toBe(300000);
    // Dev-mode payment completion (no Paystack keys in tests)
    await api().get(new URL(pay.body.authorizationUrl).pathname).expect(200);

    const open = await api().get(`/api/v1/encounters/${enc.body.id}`).set(bearer(doctor.token)).expect(200);
    expect(open.body.status).toBe('WITH_DOCTOR');
    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(doctor.token)).send({ text: 'Thanks for waiting. How is the fever now?' }).expect(200);
    await api().post(`/api/v1/encounters/${enc.body.id}/close`).set(bearer(doctor.token)).send({ reason: 'Advised malaria test' }).expect(200);
  });

  it('a handoff past its SLA escalates to the national pool and alerts the hospital admins', async () => {
    const hospital = await createHospital();
    const patient = await createPatient();
    await api().post('/api/v1/me/consents').set(bearer(patient.token)).send({ hospitalId: hospital.hospitalId, scope: 'ENCOUNTERS_ONLY' }).expect(201);
    await api().patch('/api/v1/me/patient-profile').set(bearer(patient.token)).send({ preferredHospitalId: hospital.hospitalId }).expect(200);
    const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
    await api().post(`/api/v1/encounters/${enc.body.id}/request-doctor`).set(bearer(patient.token)).expect(200);

    const handoff = await prisma.handoff.findFirstOrThrow({ where: { encounterId: enc.body.id } });
    const escalated = await escalateOverdueHandoffs(new Date(handoff.slaDeadline.getTime() + 1000));
    expect(escalated).toBeGreaterThanOrEqual(1);
    const after = await prisma.handoff.findUniqueOrThrow({ where: { id: handoff.id } });
    expect(after.status).toBe('ESCALATED');
    expect(after.targetHospitalId).toBeNull();
    expect(await prisma.notification.count({ where: { userId: hospital.adminId, type: 'queue.sla_breach' } })).toBe(1);
    // The sweep handles every overdue case; a reused local test database can hold hundreds, so allow time.
  }, 180_000);

  it('a patient cannot open another patient’s consultation', async () => {
    const a = await createPatient();
    const b = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(a.token)).send({}).expect(201);
    await api().get(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(b.token)).expect(404);
    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(b.token)).send({ text: 'hi' }).expect(404);
  });

  it('message bodies are encrypted at rest', async () => {
    const p = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(p.token)).send({}).expect(201);
    await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(p.token)).send({ text: 'secret symptom detail' }).expect(200);
    const row = await prisma.message.findFirstOrThrow({ where: { encounterId: enc.body.id, senderType: 'PATIENT' } });
    expect(row.bodyEnc).not.toContain('secret');
    expect(row.bodyEnc!.startsWith('v1.')).toBe(true);
  });
});

describe('Paystack webhook', () => {
  it('rejects unsigned or wrongly-signed webhooks and settles valid ones', async () => {
    const original = env.PAYSTACK_SECRET_KEY;
    env.PAYSTACK_SECRET_KEY = 'sk_test_webhook_secret';
    try {
      const p = await createPatient();
      const ref = `sd_webhook_${Date.now()}`;
      await prisma.payment.create({ data: { userId: p.id, amountKobo: 5000, reference: ref } });
      const body = JSON.stringify({ event: 'charge.success', data: { reference: ref, amount: 5000 } });
      await api().post('/api/v1/payments/paystack/webhook').set('Content-Type', 'application/json').send(body).expect(401);
      await api().post('/api/v1/payments/paystack/webhook').set('Content-Type', 'application/json').set('x-paystack-signature', 'bad').send(body).expect(401);
      await api()
        .post('/api/v1/payments/paystack/webhook')
        .set('Content-Type', 'application/json')
        .set('x-paystack-signature', hmacSha512Hex(env.PAYSTACK_SECRET_KEY, body))
        .send(body)
        .expect(200);
      expect((await prisma.payment.findUniqueOrThrow({ where: { reference: ref } })).status).toBe('SUCCESS');
    } finally {
      env.PAYSTACK_SECRET_KEY = original;
    }
  });
});
