import { describe, expect, it } from 'vitest';
import { api, bearer, createDoctor, createHospital, createPatient } from './helpers.js';

// Minimal real file headers so type sniffing (magic bytes) recognises them.
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.from([0, 0, 0, 0]), Buffer.from('mp42isom'), Buffer.alloc(64)]);
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c40000000049454e44ae426082', 'hex');

describe('photos and videos in a consultation', () => {
  it('patient and doctor can both send photos and videos; files are only reachable via signed links', async () => {
    const hospital = await createHospital();
    const doctor = await createDoctor(hospital, { onDuty: true });
    const patient = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);

    const photo = await api().post(`/api/v1/encounters/${enc.body.id}/attachments`).set(bearer(patient.token)).field('kind', 'image').attach('file', PNG, { filename: 'rash.png', contentType: 'image/png' }).expect(200);
    expect(photo.body.message.type).toBe('IMAGE');

    // The assistant may already have handed off after the photo; if not, ask for a doctor.
    const state = await api().get(`/api/v1/encounters/${enc.body.id}`).set(bearer(patient.token)).expect(200);
    if (state.body.status === 'AI_INTAKE') await api().post(`/api/v1/encounters/${enc.body.id}/request-doctor`).set(bearer(patient.token)).expect(200);
    await api().post(`/api/v1/clinical/encounters/${enc.body.id}/accept`).set(bearer(doctor.token)).expect(200);
    const pay = await api().post(`/api/v1/payments/encounters/${enc.body.id}`).set(bearer(patient.token)).send({}).expect(200);
    await api().get(new URL(pay.body.authorizationUrl).pathname).expect(200);

    const video = await api().post(`/api/v1/encounters/${enc.body.id}/attachments`).set(bearer(patient.token)).field('kind', 'video').field('durationSec', '12').attach('file', MP4, { filename: 'walking.mp4', contentType: 'video/mp4' }).expect(200);
    expect(video.body.message.type).toBe('VIDEO');
    expect(video.body.message.attachment.mimeType).toBe('video/mp4');

    const docVideo = await api().post(`/api/v1/encounters/${enc.body.id}/attachments`).set(bearer(doctor.token)).field('kind', 'video').attach('file', MP4, { filename: 'exercise.mp4', contentType: 'video/mp4' }).expect(200);
    expect(docVideo.body.message.senderType).toBe('DOCTOR');

    // Doctor can get a signed link to the patient's video; an unrelated patient cannot.
    const link = await api().get(`/api/v1/files/${video.body.message.attachment.id}/url`).set(bearer(doctor.token)).expect(200);
    const file = await api().get(new URL(link.body.url).pathname + new URL(link.body.url).search).expect(200);
    expect(file.headers['content-type']).toBe('video/mp4');
    const stranger = await createPatient();
    await api().get(`/api/v1/files/${video.body.message.attachment.id}/url`).set(bearer(stranger.token)).expect(404);
  });

  it('voice notes upload and play back the way browsers and phones fetch media', async () => {
    // A real WebM (EBML) header with the "webm" doc type, as Chrome's MediaRecorder writes it.
    const WEBM = Buffer.concat([Buffer.from('1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810442858102', 'hex'), Buffer.alloc(200, 1)]);
    const patient = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
    const sent = await api()
      .post(`/api/v1/encounters/${enc.body.id}/attachments`)
      .set(bearer(patient.token))
      .field('kind', 'voice')
      .field('durationSec', '4')
      .attach('file', WEBM, { filename: 'voice-note.webm', contentType: 'audio/webm' })
      .expect(200);
    expect(sent.body.message.type).toBe('VOICE_NOTE');
    expect(sent.body.message.attachment.mimeType).toBe('audio/webm');

    const link = await api().get(`/api/v1/files/${sent.body.message.attachment.id}/url`).set(bearer(patient.token)).expect(200);
    const path = new URL(link.body.url).pathname + new URL(link.body.url).search;

    // The web app runs on another origin than the API, so the player must be allowed to embed it.
    const whole = await api().get(path).expect(200);
    expect(whole.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(whole.headers['accept-ranges']).toBe('bytes');
    expect(Number(whole.headers['content-length'])).toBe(WEBM.length);

    // Safari / iOS and seeking use byte ranges.
    const part = await api().get(path).set('Range', 'bytes=0-9').expect(206);
    expect(part.headers['content-range']).toBe(`bytes 0-9/${WEBM.length}`);
    expect(part.body.length ?? Buffer.byteLength(part.text ?? '')).toBe(10);
    await api().get(path).set('Range', `bytes=${WEBM.length + 5}-`).expect(416);
  });

  it('rejects a file whose bytes do not match the declared kind', async () => {
    const patient = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
    await api().post(`/api/v1/encounters/${enc.body.id}/attachments`).set(bearer(patient.token)).field('kind', 'video').attach('file', PNG, { filename: 'fake.mp4', contentType: 'video/mp4' }).expect(400);
    await api().post(`/api/v1/encounters/${enc.body.id}/attachments`).set(bearer(patient.token)).field('kind', 'image').attach('file', Buffer.from('MZ fake exe'), { filename: 'x.png', contentType: 'image/png' }).expect(400);
  });
});
