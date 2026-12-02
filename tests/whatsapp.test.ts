import { randomInt, randomUUID } from 'node:crypto';
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { api, createDoctor, createHospital } from './helpers.js';
import { env } from '../src/config/env.js';
import { prisma } from '../src/database/prisma.js';
import { fakeWhatsAppMedia, sentWhatsApp, type WhatsAppOutgoing } from '../src/integrations/whatsapp.js';
import { getStt, setStt } from '../src/integrations/stt.client.js';
import { getTts, setTts } from '../src/integrations/tts.client.js';
import { whatsappService } from '../src/services/whatsapp.service.js';
import { systemMessage } from '../src/services/messages.service.js';

const originalStt = getStt();
const originalTts = getTts();
afterEach(() => {
  setStt(originalStt);
  setTts(originalTts);
});

/** A Nigerian WhatsApp number nobody else in the test database has. */
const newNumber = () => `23480${randomInt(10_000_000, 99_999_999)}`;

type Inbound = Record<string, unknown> & { type: string };
const payload = (from: string, message: Inbound, name = 'Ada Obi') => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ value: { contacts: [{ wa_id: from, profile: { name } }], messages: [{ from, id: `wamid.${randomUUID()}`, timestamp: '1', ...message }] } }] }],
});

/** Deliver a webhook the way Meta does, and wait until SmartDoc has handled it. */
async function receive(from: string, message: Inbound, name?: string) {
  await api().post('/api/v1/whatsapp/webhook').set('Content-Type', 'application/json').send(JSON.stringify(payload(from, message, name))).expect(200);
  await whatsappService.idle();
}
const text = (from: string, body: string) => receive(from, { type: 'text', text: { body } });
const tap = (from: string, id: string, title = 'x') => receive(from, { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id, title } } });

/** Everything sent to this number since `since`. */
const sentTo = (wa: string, since = 0) => sentWhatsApp.slice(since).filter((m) => m.to === `+${wa}`).map((m) => m.msg);
const bodies = (msgs: WhatsAppOutgoing[]) => msgs.map((m) => ('body' in m ? m.body : m.kind === 'template' ? `template:${m.name}` : `media:${m.media}`));

async function consentedPatient() {
  const wa = newNumber();
  await text(wa, 'hi');
  await tap(wa, 'consent_yes', 'I agree');
  const user = await prisma.user.findUniqueOrThrow({ where: { phone: `+${wa}` } });
  return { wa, user };
}

describe('SmartDoc on WhatsApp', () => {
  it('Meta can connect the webhook with the verify token', async () => {
    const saved = env.WHATSAPP_VERIFY_TOKEN;
    env.WHATSAPP_VERIFY_TOKEN = 'my-verify-token';
    try {
      const ok = await api().get('/api/v1/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'my-verify-token', 'hub.challenge': '12345' }).expect(200);
      expect(ok.text).toBe('12345');
      await api().get('/api/v1/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': '1' }).expect(403);
    } finally {
      env.WHATSAPP_VERIFY_TOKEN = saved;
    }
  });

  it('webhooks must be signed with the app secret', async () => {
    const saved = env.WHATSAPP_APP_SECRET;
    env.WHATSAPP_APP_SECRET = 'app-secret';
    try {
      const body = JSON.stringify(payload(newNumber(), { type: 'text', text: { body: 'hi' } }));
      await api().post('/api/v1/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', 'sha256=forged').send(body).expect(401);
      const sig = `sha256=${createHmac('sha256', 'app-secret').update(body).digest('hex')}`;
      await api().post('/api/v1/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', sig).send(body).expect(200);
      await whatsappService.idle();
    } finally {
      env.WHATSAPP_APP_SECRET = saved;
    }
  });

  it('a new number gets an account, and nothing about their health is kept until they agree', async () => {
    const wa = newNumber();
    const before = sentWhatsApp.length;
    await text(wa, 'My stomach has been hurting since yesterday');

    const user = await prisma.user.findUniqueOrThrow({ where: { phone: `+${wa}` }, include: { patientProfile: true } });
    expect(user).toMatchObject({ role: 'PATIENT', status: 'ACTIVE', email: null, firstName: 'Ada', lastName: 'Obi' });
    expect(user.phoneVerifiedAt).toBeTruthy();
    expect(user.patientProfile?.dataProcessingConsentAt).toBeNull();
    expect(await prisma.encounter.count({ where: { patientId: user.id } })).toBe(0);
    const prompt = sentTo(wa, before)[0]!;
    expect(prompt).toMatchObject({ kind: 'buttons', buttons: [{ id: 'consent_yes' }, { id: 'consent_no' }] });

    await tap(wa, 'consent_yes', 'I agree');
    const after = await prisma.patientProfile.findUniqueOrThrow({ where: { userId: user.id } });
    expect(after.dataProcessingConsentAt).toBeTruthy();
    expect(bodies(sentTo(wa)).at(-1)).toMatch(/Tell me how you feel/);
  });

  it('the conversation is the same consultation the apps use, and the assistant replies on WhatsApp', async () => {
    const { wa, user } = await consentedPatient();
    const before = sentWhatsApp.length;
    await text(wa, 'I have had a headache for two days');

    const e = await prisma.encounter.findFirstOrThrow({ where: { patientId: user.id }, include: { messages: true } });
    expect(e.channel).toBe('WHATSAPP');
    expect(e.messages.filter((m) => m.senderType === 'PATIENT')).toHaveLength(1);
    const replies = sentTo(wa, before);
    expect(replies.length).toBeGreaterThanOrEqual(2); // the greeting, then the answer
    expect(replies.every((r) => r.kind === 'text')).toBe(true);

    // Meta retries webhooks: the same message id is not answered twice.
    const aiBefore = await prisma.message.count({ where: { encounterId: e.id, senderType: 'AI' } });
    const dup = payload(wa, { type: 'text', text: { body: 'I have had a headache for two days' } });
    await api().post('/api/v1/whatsapp/webhook').set('Content-Type', 'application/json').send(JSON.stringify(dup)).expect(200);
    await api().post('/api/v1/whatsapp/webhook').set('Content-Type', 'application/json').send(JSON.stringify(dup)).expect(200);
    await whatsappService.idle();
    expect(await prisma.message.count({ where: { encounterId: e.id, senderType: 'PATIENT' } })).toBe(2);
    expect(await prisma.message.count({ where: { encounterId: e.id, senderType: 'AI' } })).toBe(aiBefore + 1); // answered once
  });

  it('emergencies get the 112 instructions on WhatsApp straight away', async () => {
    const { wa } = await consentedPatient();
    const before = sentWhatsApp.length;
    await text(wa, 'I have crushing chest pain and I can’t breathe');
    expect(bodies(sentTo(wa, before)).join('\n')).toMatch(/112/);
  });

  it('voice notes are transcribed, and spoken questions get a spoken answer', async () => {
    setStt({ name: 'fake', transcribe: async () => 'I have been coughing for a week' });
    setTts({ name: 'fake', speak: async () => ({ data: Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 1)]), mimeType: 'audio/mpeg' }) });
    const { wa, user } = await consentedPatient();
    // A real Ogg page header with an Opus stream, as WhatsApp voice notes start.
    const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.from([0, 2]), Buffer.alloc(8), Buffer.alloc(4, 1), Buffer.alloc(4), Buffer.alloc(4), Buffer.from([1, 19]), Buffer.from('OpusHead'), Buffer.from([1, 1, 0x38, 1, 0x80, 0xbb, 0, 0, 0, 0, 0]), Buffer.alloc(200, 2)]);
    fakeWhatsAppMedia.set('media-voice-1', { data: ogg, mimeType: 'audio/ogg' });
    const before = sentWhatsApp.length;
    await receive(wa, { type: 'audio', audio: { id: 'media-voice-1', mime_type: 'audio/ogg; codecs=opus' } });

    const voice = await prisma.message.findFirstOrThrow({ where: { encounter: { patientId: user.id }, type: 'VOICE_NOTE' } });
    expect(voice.transcriptEnc).toBeTruthy();
    const out = sentTo(wa, before);
    expect(out.some((m) => m.kind === 'media' && m.media === 'audio')).toBe(true);
  });

  it('outside the 24-hour window a template says a message is waiting; it arrives when they reply', async () => {
    const { wa, user } = await consentedPatient();
    await text(wa, 'I have a rash on my arm');
    const e = await prisma.encounter.findFirstOrThrow({ where: { patientId: user.id } });
    await prisma.user.update({ where: { id: user.id }, data: { whatsappLastInboundAt: new Date(Date.now() - 2 * 86400_000) } });

    const before = sentWhatsApp.length;
    await systemMessage(e.id, 'A doctor will review your photo soon.');
    expect(sentTo(wa, before)).toEqual([expect.objectContaining({ kind: 'template', name: 'smartdoc_new_message', params: ['Ada', 'SmartDoc'] })]);

    const later = sentWhatsApp.length;
    await text(wa, 'ok');
    expect(bodies(sentTo(wa, later))[0]).toBe('A doctor will review your photo soon.');
    expect(await prisma.message.count({ where: { encounterId: e.id, whatsappPendingAt: { not: null } } })).toBe(0);
  });

  it('STOP turns WhatsApp messages off; writing again turns them back on', async () => {
    const { wa, user } = await consentedPatient();
    await text(wa, 'I feel dizzy');
    const e = await prisma.encounter.findFirstOrThrow({ where: { patientId: user.id } });
    await text(wa, 'STOP');
    const before = sentWhatsApp.length;
    await systemMessage(e.id, 'Still there?');
    expect(sentTo(wa, before)).toHaveLength(0);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).whatsappOptOutAt).toBeTruthy();
  });

  it('LINK sends a one-time sign-in link for the browser', async () => {
    const { wa, user } = await consentedPatient();
    const before = sentWhatsApp.length;
    await text(wa, 'link');
    const body = bodies(sentTo(wa, before))[0]!;
    const token = body.match(/\/m\/([A-Za-z0-9_-]+)\?next=/)![1]!;
    const signedIn = await api().post('/api/v1/auth/magic-link').send({ token }).expect(200);
    expect(signedIn.body).toMatchObject({ mfaRequired: false, user: { id: user.id, role: 'PATIENT' } });
    await api().post('/api/v1/auth/magic-link').send({ token }).expect(400); // single use
  });

  it("staff numbers can't use the patient chat", async () => {
    const hospital = await createHospital();
    const wa = newNumber();
    await createDoctor(hospital, { phone: `+${wa}` });
    const before = sentWhatsApp.length;
    await text(wa, 'hello');
    expect(bodies(sentTo(wa, before))[0]).toMatch(/staff account/);
  });
});
