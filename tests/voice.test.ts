import { afterEach, describe, expect, it } from 'vitest';
import { api, bearer, createPatient } from './helpers.js';
import { getStt, setStt, type SttProvider } from '../src/integrations/stt.client.js';
import { getTts, setTts, type TtsProvider } from '../src/integrations/tts.client.js';
import { speakable, MAX_SPOKEN_CHARS } from '../src/rules/speech.rules.js';

const WEBM = Buffer.concat([Buffer.from('1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810442858102', 'hex'), Buffer.alloc(200, 1)]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), Buffer.alloc(100, 7)]);

const originalStt = getStt();
const originalTts = getTts();
afterEach(() => {
  setStt(originalStt);
  setTts(originalTts);
});

class FakeStt implements SttProvider {
  readonly name = 'fake';
  calls: { mimeType: string; language: string }[] = [];
  constructor(private text: string | Error) {}
  async transcribe(_a: Buffer, mimeType: string, language: string) {
    this.calls.push({ mimeType, language });
    if (this.text instanceof Error) throw this.text;
    return this.text;
  }
}
class FakeTts implements TtsProvider {
  readonly name = 'fake';
  spoken: { text: string; language: string }[] = [];
  async speak(text: string, language: string) {
    this.spoken.push({ text, language });
    return { data: MP3, mimeType: 'audio/mpeg' };
  }
}

const sendVoice = (token: string, encounterId: string) =>
  api().post(`/api/v1/encounters/${encounterId}/attachments`).set(bearer(token)).field('kind', 'voice').field('durationSec', '5').attach('file', WEBM, { filename: 'voice-note.webm', contentType: 'audio/webm' });

describe('talking to the AI', () => {
  it('says which voice features are on', async () => {
    const patient = await createPatient();
    const off = await api().get('/api/v1/encounters/voice').set(bearer(patient.token)).expect(200);
    expect(off.body).toEqual({ transcription: false, speech: false });
    setStt(new FakeStt('hi'));
    setTts(new FakeTts());
    const on = await api().get('/api/v1/encounters/voice').set(bearer(patient.token)).expect(200);
    expect(on.body).toEqual({ transcription: true, speech: true });
  });

  it("a patient's voice note is transcribed in their language and the AI answers what they said", async () => {
    const stt = new FakeStt('I have had a bad headache for two days');
    setStt(stt);
    const patient = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({ language: 'yo' }).expect(201);
    const res = await sendVoice(patient.token, enc.body.id).expect(200);
    expect(stt.calls).toEqual([{ mimeType: 'audio/webm', language: 'yo' }]);
    expect(res.body.message).toMatchObject({ type: 'VOICE_NOTE', transcript: 'I have had a bad headache for two days' });
    expect(res.body.aiMessage?.text).toBeTruthy();
    expect(res.body.aiMessage.text).not.toMatch(/could not be transcribed|type a short summary/i);
  });

  it('when transcription fails the voice note is still kept and the AI asks the patient to type', async () => {
    setStt(new FakeStt(new Error('provider down')));
    const patient = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
    const res = await sendVoice(patient.token, enc.body.id).expect(200);
    expect(res.body.message).toMatchObject({ type: 'VOICE_NOTE', transcript: null });
    expect(res.body.message.attachment.id).toBeTruthy();
  });

  it("the AI's reply can be heard: generated once, stored, and served through a signed link", async () => {
    const tts = new FakeTts();
    setTts(tts);
    const patient = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({ language: 'ha' }).expect(201);
    const sent = await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'I have a cough' }).expect(200);
    const replyId = sent.body.aiMessage.id;

    const first = await api().post(`/api/v1/encounters/${enc.body.id}/messages/${replyId}/speech`).set(bearer(patient.token)).expect(200);
    const second = await api().post(`/api/v1/encounters/${enc.body.id}/messages/${replyId}/speech`).set(bearer(patient.token)).expect(200);
    expect(tts.spoken).toHaveLength(1);
    // The voice follows the language the conversation is actually in (the AI updates it from what the patient writes).
    const now = await api().get(`/api/v1/encounters/${enc.body.id}`).set(bearer(patient.token)).expect(200);
    expect(tts.spoken[0]!.language).toBe(now.body.language);
    expect(new URL(first.body.url).pathname).toBe(new URL(second.body.url).pathname);

    const audio = await api().get(new URL(first.body.url).pathname + new URL(first.body.url).search).expect(200);
    expect(audio.headers['content-type']).toBe('audio/mpeg');

    // Only replies are read aloud, and only to people who can see the consultation.
    await api().post(`/api/v1/encounters/${enc.body.id}/messages/${sent.body.message.id}/speech`).set(bearer(patient.token)).expect(400);
    const stranger = await createPatient();
    const denied = await api().post(`/api/v1/encounters/${enc.body.id}/messages/${replyId}/speech`).set(bearer(stranger.token));
    expect([403, 404]).toContain(denied.status);
  });

  it('without a voice provider the app is told to use the device voice', async () => {
    const patient = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
    const sent = await api().post(`/api/v1/encounters/${enc.body.id}/messages`).set(bearer(patient.token)).send({ text: 'I have a cough' }).expect(200);
    const res = await api().post(`/api/v1/encounters/${enc.body.id}/messages/${sent.body.aiMessage.id}/speech`).set(bearer(patient.token)).expect(503);
    expect(res.body.error.code).toBe('SPEECH_UNAVAILABLE');
  });
});

describe('preparing replies to be read aloud', () => {
  it('drops Markdown symbols and link addresses, and ends list items as sentences', () => {
    expect(speakable('## What to do\n- **Drink** plenty of water\n- Rest\n\nSee [the help page](https://x.y/z).')).toBe('What to do Drink plenty of water. Rest. See the help page.');
  });

  it('caps long replies at a sentence end', () => {
    const long = 'This is one sentence. '.repeat(400);
    const out = speakable(long);
    expect(out.length).toBeLessThanOrEqual(MAX_SPOKEN_CHARS);
    expect(out.endsWith('.')).toBe(true);
  });
});
