import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createDoctor, createHospital, createPatient } from './helpers.js';
import { env } from '../src/config/env.js';
import { prisma } from '../src/database/prisma.js';
import { getRecorder, setRecorder, type CallRecorder, type RecordingResult } from '../src/integrations/call-recorder.js';

/** Stands in for LiveKit egress + the bucket. */
class FakeRecorder implements CallRecorder {
  readonly name = 'fake';
  started: { roomName: string; key: string; audioOnly: boolean }[] = [];
  stopped: string[] = [];
  removed: string[] = [];
  failStart = false;
  nextWebhook: RecordingResult | null = null;
  async start(roomName: string, key: string, audioOnly: boolean) {
    if (this.failStart) throw new Error('egress unavailable');
    this.started.push({ roomName, key, audioOnly });
    return { egressId: `EG_${this.started.length}_${Date.now()}` };
  }
  async stop(egressId: string) {
    this.stopped.push(egressId);
  }
  async fetch() {
    // A minimal MP4 header is enough: the file is stored as-is (encrypted).
    return Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), Buffer.alloc(64)]);
  }
  async remove(key: string) {
    this.removed.push(key);
  }
  async parseWebhook(_body: string, auth: string | undefined) {
    if (auth !== 'valid-signature') throw new Error('bad signature');
    return this.nextWebhook;
  }
}

const saved = { url: env.LIVEKIT_URL, key: env.LIVEKIT_API_KEY, secret: env.LIVEKIT_API_SECRET };
const original = getRecorder();
let rec: FakeRecorder;

beforeAll(() => {
  env.LIVEKIT_URL = 'wss://example.livekit.cloud';
  env.LIVEKIT_API_KEY = 'APItestkey';
  env.LIVEKIT_API_SECRET = 'test-secret-test-secret-test-secret-00';
});
afterAll(() => {
  env.LIVEKIT_URL = saved.url;
  env.LIVEKIT_API_KEY = saved.key;
  env.LIVEKIT_API_SECRET = saved.secret;
});
afterEach(() => setRecorder(original));

/** A consultation with a doctor, paid, and an answered call between them. */
async function answeredCall(type: 'AUDIO' | 'VIDEO' = 'AUDIO') {
  const hospital = await createHospital();
  const doctor = await createDoctor(hospital, { onDuty: true });
  const patient = await createPatient();
  const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
  await api().post(`/api/v1/encounters/${enc.body.id}/request-doctor`).set(bearer(patient.token)).expect(200);
  await api().post(`/api/v1/clinical/encounters/${enc.body.id}/accept`).set(bearer(doctor.token)).expect(200);
  const pay = await api().post(`/api/v1/payments/encounters/${enc.body.id}`).set(bearer(patient.token)).send({}).expect(200);
  await api().get(new URL(pay.body.authorizationUrl).pathname).expect(200);
  const call = await api().post(`/api/v1/clinical/encounters/${enc.body.id}/calls`).set(bearer(doctor.token)).send({ type }).expect(201);
  await api().post(`/api/v1/clinical/calls/${call.body.callId}/join`).set(bearer(patient.token)).expect(200);
  return { doctor, patient, encounterId: enc.body.id as string, callId: call.body.callId as string, start: call.body };
}

const rpost = (token: string, path: string, body?: object) => api().post(`/api/v1/clinical/calls/${path}`).set(bearer(token)).send(body ?? {});

describe('recording calls (both people must agree)', () => {
  it('is unavailable unless the server is set up for it', async () => {
    const { doctor, callId, start } = await answeredCall();
    expect(start.recording).toMatchObject({ available: false, status: 'OFF' });
    const res = await rpost(doctor.token, `${callId}/recording`).expect(503);
    expect(res.body.error.code).toBe('RECORDING_UNAVAILABLE');
  });

  it('nothing is recorded until the other person agrees; then it is saved encrypted in the consultation', async () => {
    rec = new FakeRecorder();
    setRecorder(rec);
    const { doctor, patient, encounterId, callId } = await answeredCall('AUDIO');

    const asked = await rpost(doctor.token, `${callId}/recording`).expect(200);
    expect(asked.body).toMatchObject({ status: 'REQUESTED', requestedById: doctor.id });
    expect(rec.started).toHaveLength(0);

    // The person who asked can't answer their own request.
    await rpost(doctor.token, `${callId}/recording/respond`, { agree: true }).expect(403);

    const agreed = await rpost(patient.token, `${callId}/recording/respond`, { agree: true }).expect(200);
    expect(agreed.body.status).toBe('RECORDING');
    expect(rec.started).toEqual([expect.objectContaining({ key: `call-recordings/${callId}.mp4`, audioOnly: true })]);
    const row = await prisma.call.findUniqueOrThrow({ where: { id: callId } });
    expect(row.patientConsentAt).toBeTruthy();
    expect(row.doctorConsentAt).toBeTruthy();

    const msgs = await api().get(`/api/v1/encounters/${encounterId}/messages`).set(bearer(patient.token)).expect(200);
    expect(msgs.body.some((m: { senderType: string; text: string }) => m.senderType === 'SYSTEM' && /being recorded/.test(m.text))).toBe(true);

    // Either person can stop; LiveKit then reports the finished file.
    const stopped = await rpost(patient.token, `${callId}/recording/stop`).expect(200);
    expect(stopped.body.status).toBe('PROCESSING');
    expect(rec.stopped).toHaveLength(1);

    rec.nextWebhook = { egressId: row.recordingEgressId!, ok: true, durationSec: 185 };
    await api().post('/api/v1/calls/livekit/webhook').set('Authorization', 'valid-signature').set('Content-Type', 'application/webhook+json').send('{}').expect(200);
    // A repeated webhook doesn't save it twice.
    await api().post('/api/v1/calls/livekit/webhook').set('Authorization', 'valid-signature').set('Content-Type', 'application/webhook+json').send('{}').expect(200);

    const after = await prisma.call.findUniqueOrThrow({ where: { id: callId } });
    expect(after.recordingStatus).toBe('SAVED');
    expect(rec.removed).toEqual([`call-recordings/${callId}.mp4`]); // only the encrypted copy is kept

    const all = await api().get(`/api/v1/encounters/${encounterId}/messages`).set(bearer(doctor.token)).expect(200);
    const recordings = all.body.filter((m: { attachment: { id: string } | null; senderType: string }) => m.senderType === 'SYSTEM' && m.attachment);
    expect(recordings).toHaveLength(1);
    expect(recordings[0]).toMatchObject({ type: 'VOICE_NOTE', text: 'Recording of the voice call (3 min)', attachment: { id: after.recordingAttachmentId, mimeType: 'audio/mp4', durationSec: 185 } });

    // The recording is consultation media: the patient can play it, a stranger can't.
    await api().get(`/api/v1/files/${after.recordingAttachmentId}/url`).set(bearer(patient.token)).expect(200);
    const stranger = await createPatient();
    await api().get(`/api/v1/files/${after.recordingAttachmentId}/url`).set(bearer(stranger.token)).expect(404);

    const trail = await prisma.auditLog.findMany({ where: { resourceId: callId }, select: { action: true } });
    expect(trail.map((t) => t.action)).toEqual(expect.arrayContaining(['call.recording.request', 'call.recording.start', 'call.recording.stop', 'call.recording.saved']));
  });

  it('the other person can decline, and ending the call stops a recording', async () => {
    rec = new FakeRecorder();
    setRecorder(rec);
    const { doctor, patient, callId } = await answeredCall('VIDEO');

    await rpost(patient.token, `${callId}/recording`).expect(200);
    const declined = await rpost(doctor.token, `${callId}/recording/respond`, { agree: false }).expect(200);
    expect(declined.body.status).toBe('DECLINED');
    expect(rec.started).toHaveLength(0);

    // Asking again after a "no" is allowed; this time they agree, then the call ends.
    await rpost(patient.token, `${callId}/recording`).expect(200);
    await rpost(doctor.token, `${callId}/recording/respond`, { agree: true }).expect(200);
    expect(rec.started[0]).toMatchObject({ audioOnly: false });
    await rpost(doctor.token, `${callId}/end`).expect(200);
    expect(rec.stopped).toHaveLength(1);
    expect((await prisma.call.findUniqueOrThrow({ where: { id: callId } })).recordingStatus).toBe('PROCESSING');
  });

  it('webhooks with a bad signature are rejected', async () => {
    rec = new FakeRecorder();
    setRecorder(rec);
    await api().post('/api/v1/calls/livekit/webhook').set('Authorization', 'forged').set('Content-Type', 'application/webhook+json').send('{}').expect(401);
  });

  it('if recording cannot start, the call goes on and both are told', async () => {
    rec = new FakeRecorder();
    rec.failStart = true;
    setRecorder(rec);
    const { doctor, patient, callId } = await answeredCall();
    await rpost(doctor.token, `${callId}/recording`).expect(200);
    const res = await rpost(patient.token, `${callId}/recording/respond`, { agree: true }).expect(503);
    expect(res.body.error.code).toBe('RECORDING_FAILED');
    expect((await prisma.call.findUniqueOrThrow({ where: { id: callId } })).recordingStatus).toBe('FAILED');
  });
});
