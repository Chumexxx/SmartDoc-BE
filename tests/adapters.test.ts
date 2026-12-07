/**
 * The adapters to outside services (SMS, push, email, payments, speech, WhatsApp, Claude, Sentry), exercised on their
 * live code paths against a fake `fetch`. Checks what is sent, that secrets stay in headers, and that failures are
 * handled the way callers expect. No real network calls are made.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { env } from '../src/config/env.js';
import { sendSms, sentSms } from '../src/integrations/sms.js';
import { sendExpoPush, sentPushes } from '../src/integrations/expo-push.js';
import { renderHtml, sendEmail, sentEmails } from '../src/integrations/email.js';
import { paystack, paystackConfigured } from '../src/integrations/paystack.js';
import { spitchSpeak, spitchTranscribe, SPITCH_VOICES } from '../src/integrations/spitch.js';
import { CloudApi, toPayload, verifyWhatsAppSignature } from '../src/integrations/whatsapp.js';
import { AiUnavailableError, ClaudeProvider } from '../src/integrations/llm.client.js';
import { reportError, scrubBreadcrumb, scrubEvent } from '../src/integrations/sentry.js';
import { hmacSha512Hex } from '../src/security/crypto.js';

type Env = Record<string, unknown>;
const saved: Env = { ...env };
const setEnv = (over: Env) => Object.assign(env as unknown as Env, over);

const fetchMock = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const lastCall = () => {
  const [url, init] = fetchMock.mock.calls.at(-1)!;
  const headers = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]);
  return { url: String(url), init: init!, headers, body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body };
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(env as unknown as Env, saved);
});

describe('SMS (Termii)', () => {
  it('is recorded, not sent, in tests', async () => {
    sentSms.length = 0;
    await sendSms('+2348000000001', 'Open SmartDoc: a patient needs you');
    expect(sentSms).toEqual([{ to: '+2348000000001', text: 'Open SmartDoc: a patient needs you' }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('only logs when no provider key is set', async () => {
    setEnv({ isTest: false, SMS_PROVIDER: 'console', TERMII_API_KEY: '' });
    await sendSms('+2348000000001', 'hello');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends on the DND route without the leading plus', async () => {
    setEnv({ isTest: false, SMS_PROVIDER: 'termii', TERMII_API_KEY: 'termii-test-key', TERMII_SENDER_ID: 'SmartDoc' });
    fetchMock.mockResolvedValue(json({ ok: true }));
    await sendSms('+2348000000001', 'hello');
    const { url, body } = lastCall();
    expect(url).toBe('https://api.ng.termii.com/api/sms/send');
    expect(body).toMatchObject({ to: '2348000000001', from: 'SmartDoc', sms: 'hello', channel: 'dnd' });
  });

  it('a provider failure is logged, not thrown (alerts must not break the flow)', async () => {
    setEnv({ isTest: false, SMS_PROVIDER: 'termii', TERMII_API_KEY: 'termii-test-key' });
    fetchMock.mockResolvedValue(json({}, 500));
    await expect(sendSms('+2348000000001', 'hello')).resolves.toBeUndefined();
  });
});

describe('push (Expo)', () => {
  const msg = { type: 'handoff', title: 'New urgent case', body: 'Open SmartDoc', data: { encounterId: 'e-1' } };

  it('does nothing without tokens', async () => {
    setEnv({ isTest: false });
    await sendExpoPush([], msg, true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is recorded in tests', async () => {
    sentPushes.length = 0;
    await sendExpoPush(['ExponentPushToken[a]'], msg, false);
    expect(sentPushes).toEqual([{ to: 'ExponentPushToken[a]', title: 'New urgent case' }]);
  });

  it('urgent pushes use high priority and the urgent channel', async () => {
    setEnv({ isTest: false });
    fetchMock.mockResolvedValue(json({ data: [] }));
    await sendExpoPush(['ExponentPushToken[a]', 'ExponentPushToken[b]'], msg, true);
    const { body } = lastCall();
    expect(body).toHaveLength(2);
    expect(body[0]).toMatchObject({ to: 'ExponentPushToken[a]', priority: 'high', channelId: 'urgent', data: { type: 'handoff', encounterId: 'e-1' } });
  });

  it('routine pushes use the default channel; network errors are swallowed', async () => {
    setEnv({ isTest: false });
    fetchMock.mockResolvedValueOnce(json({}, 503));
    await sendExpoPush(['ExponentPushToken[a]'], msg, false);
    expect(lastCall().body[0]).toMatchObject({ priority: 'default', channelId: 'default' });
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await expect(sendExpoPush(['ExponentPushToken[a]'], msg, false)).resolves.toBeUndefined();
  });
});

describe('email', () => {
  it('escapes everything it puts into HTML', () => {
    const html = renderHtml('Hi <script>alert("x")</script> & co\n\nYour code is 123456');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; co');
    expect(html.match(/<p style="margin:0 0 14px">/g)).toHaveLength(2);
  });

  it('people without an email address (WhatsApp patients) are skipped', async () => {
    sentEmails.length = 0;
    await sendEmail({ to: null, subject: 'x', text: 'y' });
    expect(sentEmails).toHaveLength(0);
  });

  it('sends through Resend when configured', async () => {
    setEnv({ isTest: false, EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_test_key', EMAIL_FROM: 'SmartDoc <no-reply@smartdoc.ng>' });
    fetchMock.mockResolvedValue(json({ id: 'em_1' }));
    await sendEmail({ to: 'ada@test.ng', subject: 'Your code', text: 'Code: 123456' });
    const { url, headers, body } = lastCall();
    expect(url).toBe('https://api.resend.com/emails');
    expect(headers.get('authorization')).toBe('Bearer re_test_key');
    expect(body).toMatchObject({ to: ['ada@test.ng'], subject: 'Your code', text: 'Code: 123456' });
    expect(body.html).toContain('Code: 123456');
  });

  it('a Resend failure is raised so the caller can retry', async () => {
    setEnv({ isTest: false, EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_test_key' });
    fetchMock.mockResolvedValue(new Response('domain not verified', { status: 403 }));
    await expect(sendEmail({ to: 'ada@test.ng', subject: 's', text: 't' })).rejects.toThrow(/Resend failed: 403 domain not verified/);
  });

  it('without a provider, development prints instead of sending', async () => {
    setEnv({ isTest: false, EMAIL_PROVIDER: 'smtp', RESEND_API_KEY: '' });
    await expect(sendEmail({ to: 'ada@test.ng', subject: 's', text: 't' })).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('payments (Paystack)', () => {
  beforeEach(() => setEnv({ PAYSTACK_SECRET_KEY: 'sk_test_paystack' }));

  it('starts a payment in naira and kobo with the secret key in the header only', async () => {
    expect(paystackConfigured()).toBe(true);
    fetchMock.mockResolvedValue(json({ status: true, data: { authorization_url: 'https://checkout.paystack.com/abc' } }));
    const out = await paystack.initialize({ email: 'ada@test.ng', amountKobo: 500000, reference: 'ref-1', callbackUrl: 'https://app/cb', metadata: { encounterId: 'e-1' } });
    expect(out.authorization_url).toBe('https://checkout.paystack.com/abc');
    const { url, headers, body } = lastCall();
    expect(url).toBe('https://api.paystack.co/transaction/initialize');
    expect(headers.get('authorization')).toBe('Bearer sk_test_paystack');
    expect(body).toEqual({ email: 'ada@test.ng', amount: 500000, currency: 'NGN', reference: 'ref-1', callback_url: 'https://app/cb', metadata: { encounterId: 'e-1' } });
  });

  it('verifies a reference (escaped in the URL)', async () => {
    fetchMock.mockResolvedValue(json({ status: true, data: { status: 'success', amount: 500000 } }));
    await expect(paystack.verify('ref/1')).resolves.toEqual({ status: 'success', amount: 500000 });
    expect(lastCall().url).toBe('https://api.paystack.co/transaction/verify/ref%2F1');
  });

  it('turns provider failures into a friendly 502', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: false, message: 'Invalid key' }, 401));
    await expect(paystack.verify('ref-1')).rejects.toMatchObject({ status: 502, code: 'PAYMENT_PROVIDER_ERROR' });
    fetchMock.mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 502 }));
    await expect(paystack.verify('ref-1')).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_ERROR' });
  });

  it('accepts only webhooks signed with the secret key over the exact body', () => {
    const raw = Buffer.from('{"event":"charge.success"}');
    const good = hmacSha512Hex('sk_test_paystack', raw);
    expect(paystack.validSignature(good, raw)).toBe(true);
    expect(paystack.validSignature(good, Buffer.from('{"event":"charge.success" }'))).toBe(false);
    expect(paystack.validSignature(undefined, raw)).toBe(false);
    expect(paystack.validSignature(good, '{"event":"charge.success"}')).toBe(false);
    setEnv({ PAYSTACK_SECRET_KEY: '' });
    expect(paystack.validSignature(good, raw)).toBe(false);
  });
});

describe('speech (Spitch)', () => {
  beforeEach(() => setEnv({ SPITCH_API_KEY: 'spitch-test-key' }));

  it('transcribes without naming a language, so Spitch detects it', async () => {
    fetchMock.mockResolvedValue(json({ text: '  Afo na-egbu m  ' }));
    await expect(spitchTranscribe(Buffer.from('audio'), 'audio/ogg')).resolves.toBe('Afo na-egbu m');
    const { url, headers, init } = lastCall();
    expect(url).toBe('https://api.spitch.app/v1/transcriptions');
    expect(headers.get('authorization')).toBe('Bearer spitch-test-key');
    const form = init.body as FormData;
    expect(form.get('language')).toBeNull();
    expect((form.get('content') as File).name).toBe('voice-note.ogg');
  });

  it('an empty transcript is null', async () => {
    fetchMock.mockResolvedValue(json({ text: '   ' }));
    await expect(spitchTranscribe(Buffer.from('a'), 'audio/unknown')).resolves.toBeNull();
    expect(((lastCall().init.body as FormData).get('content') as File).name).toBe('voice-note.webm');
  });

  it('speaks Yoruba with the Yoruba code and voice; Pidgin leaves the language out', async () => {
    fetchMock.mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])));
    const yo = await spitchSpeak('Ẹ ku àárọ̀', 'yo');
    expect(yo).toEqual({ data: Buffer.from([1, 2, 3]), mimeType: 'audio/mpeg' });
    expect(lastCall().body).toMatchObject({ language: 'yo', voice: SPITCH_VOICES.yo, format: 'mp3' });
    await spitchSpeak('How you dey', 'pcm');
    expect(lastCall().body.language).toBeUndefined();
    expect(lastCall().body.voice).toBe(SPITCH_VOICES.pcm);
  });

  it('errors carry the status but never the patient audio or text', async () => {
    fetchMock.mockResolvedValue(new Response('quota exceeded', { status: 429 }));
    const err = await spitchSpeak('My chest hurts', 'en').catch((e: Error) => e);
    expect(String(err)).toMatch(/Spitch \/speech failed: 429 quota exceeded/);
    expect(String(err)).not.toContain('chest');
  });
});

describe('WhatsApp (Cloud API)', () => {
  beforeEach(() => setEnv({ WHATSAPP_ACCESS_TOKEN: 'wa-test-token', WHATSAPP_PHONE_NUMBER_ID: '1234', WHATSAPP_API_VERSION: 'v23.0' }));

  it('builds each message type within WhatsApp limits', () => {
    expect(toPayload({ kind: 'text', body: 'x'.repeat(5000) })).toMatchObject({ type: 'text', text: { body: 'x'.repeat(4096) } });
    const buttons = toPayload({ kind: 'buttons', body: 'Pick', buttons: [1, 2, 3, 4].map((i) => ({ id: `b${i}`, title: `A very long button title ${i}` })) }) as { interactive: { action: { buttons: { reply: { title: string } }[] } } };
    expect(buttons.interactive.action.buttons).toHaveLength(3);
    expect(buttons.interactive.action.buttons[0]!.reply.title).toHaveLength(20);
    expect(toPayload({ kind: 'media', media: 'audio', id: 'm1', caption: 'ignored' })).toEqual({ type: 'audio', audio: { id: 'm1' } });
    expect(toPayload({ kind: 'media', media: 'document', link: 'https://x/rx.pdf', caption: 'Your prescription', filename: 'rx.pdf' })).toEqual({ type: 'document', document: { link: 'https://x/rx.pdf', caption: 'Your prescription', filename: 'rx.pdf' } });
    expect(toPayload({ kind: 'template', name: 'otp', language: 'en', params: ['123456'], codeButton: '123456' })).toMatchObject({
      template: { name: 'otp', language: { code: 'en' }, components: [{ type: 'body' }, { type: 'button', sub_type: 'url' }] },
    });
    expect(toPayload({ kind: 'template', name: 'hello', language: 'en', params: [] })).toMatchObject({ template: { components: [] } });
  });

  it('sends to the number as digits only, with the token in the header', async () => {
    fetchMock.mockResolvedValue(json({ messages: [{ id: 'wamid.1' }] }));
    await new CloudApi().send('+234 800 000 0001', { kind: 'text', body: 'Hello' });
    const { url, headers, body } = lastCall();
    expect(url).toBe('https://graph.facebook.com/v23.0/1234/messages');
    expect(headers.get('authorization')).toBe('Bearer wa-test-token');
    expect(body).toMatchObject({ messaging_product: 'whatsapp', to: '2348000000001', type: 'text' });
  });

  it('marks messages read', async () => {
    fetchMock.mockResolvedValue(json({ success: true }));
    await new CloudApi().markRead('wamid.9');
    expect(lastCall().body).toEqual({ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.9' });
  });

  it('downloads media in two steps and keeps the plain MIME type', async () => {
    fetchMock.mockResolvedValueOnce(json({ url: 'https://lookaside.fbsbx.com/m1', mime_type: 'audio/ogg; codecs=opus' }));
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([9, 9])));
    const out = await new CloudApi().download('m1');
    expect(out).toEqual({ data: Buffer.from([9, 9]), mimeType: 'audio/ogg' });
    expect(String(fetchMock.mock.calls[1]![0])).toBe('https://lookaside.fbsbx.com/m1');
  });

  it('a failed media download is an error', async () => {
    fetchMock.mockResolvedValueOnce(json({ url: 'https://lookaside.fbsbx.com/m1', mime_type: 'image/jpeg' }));
    fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
    await expect(new CloudApi().download('m1')).rejects.toThrow(/download failed: 404/);
  });

  it('uploads a voice reply and returns its media id', async () => {
    fetchMock.mockResolvedValue(json({ id: 'media-77' }));
    await expect(new CloudApi().upload(Buffer.from('mp3'), 'audio/mpeg', 'reply.mp3')).resolves.toBe('media-77');
    expect(lastCall().url).toBe('https://graph.facebook.com/v23.0/1234/media');
    expect((lastCall().init.body as FormData).get('type')).toBe('audio/mpeg');
  });

  it('API errors include Meta’s explanation', async () => {
    fetchMock.mockResolvedValue(new Response('{"error":{"message":"Re-engagement message"}}', { status: 400 }));
    await expect(new CloudApi().send('+2348000000001', { kind: 'text', body: 'Hi' })).rejects.toThrow(/400 .*Re-engagement/);
  });

  it('webhook signatures: checked with the app secret; unsigned only outside production', () => {
    const raw = Buffer.from('{"entry":[]}');
    setEnv({ WHATSAPP_APP_SECRET: 'app-secret' });
    const sig = `sha256=${createHmac('sha256', 'app-secret').update(raw).digest('hex')}`;
    expect(verifyWhatsAppSignature(raw, sig)).toBe(true);
    expect(verifyWhatsAppSignature(Buffer.from('{"entry":[1]}'), sig)).toBe(false);
    expect(verifyWhatsAppSignature(raw, 'md5=abc')).toBe(false);
    expect(verifyWhatsAppSignature(raw, undefined)).toBe(false);
    setEnv({ WHATSAPP_APP_SECRET: '', isProd: false });
    expect(verifyWhatsAppSignature(raw, undefined)).toBe(true);
    setEnv({ isProd: true });
    expect(verifyWhatsAppSignature(raw, undefined)).toBe(false);
  });
});

describe('Claude', () => {
  const intake = { reply: 'Sorry to hear that. How long?', language: 'pcm', triage_level: null, red_flags: [], triage_rationale: '', request_doctor: false, chief_complaint: 'Headache', title: 'Headache' };
  const message = (over: object) => ({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: JSON.stringify(intake) }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 }, ...over });
  const provider = () => new ClaudeProvider('sk-ant-test', 'claude-opus-5-5', { fetch: fetchMock, maxRetries: 0 });
  const sent = () => JSON.parse(String(fetchMock.mock.calls.at(-1)![1]!.body));

  it('asks for structured output, caches the fixed instructions and merges same-speaker turns', async () => {
    fetchMock.mockResolvedValue(json(message({})));
    const out = await provider().intakeTurn('Patient: 34F', [
      { role: 'assistant', text: 'Welcome' },
      { role: 'user', text: 'Head dey pain me' },
      { role: 'user', text: 'Since yesterday' },
      { role: 'assistant', text: 'Any fever?' },
    ]);
    expect(out).toEqual(intake);
    const body = sent();
    expect(body.model).toBe('claude-opus-5-5');
    expect(body.system[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(body.system[1].text).toBe('Patient: 34F');
    expect(body.messages).toEqual([
      { role: 'user', content: 'Head dey pain me\n\nSince yesterday' },
      { role: 'assistant', content: 'Any fever?' },
    ]);
    expect(body.output_config.format.type).toBe('json_schema');
  });

  it('summarises the conversation for the doctor', async () => {
    const summary = { presenting_complaint: 'Headache', history_of_presenting_complaint: '2 days', associated_symptoms: [], relevant_history: [], medications_and_remedies_taken: [], allergies: [], red_flags: [], gaps: [], suggested_questions: [] };
    fetchMock.mockResolvedValue(json(message({ content: [{ type: 'text', text: JSON.stringify(summary) }] })));
    await expect(provider().summarise('ctx', 'Patient: headache')).resolves.toEqual(summary);
    expect(sent().messages[0].content).toContain('Patient: headache');
  });

  it.each([
    ['a refusal', message({ stop_reason: 'refusal', stop_details: { category: 'medical' } }), 'AI declined'],
    ['a cut-off answer', message({ stop_reason: 'max_tokens' }), 'AI response truncated'],
    ['no text', message({ content: [] }), 'Empty AI response'],
    ['the wrong shape', message({ content: [{ type: 'text', text: '{"reply":""}' }] }), 'AI response did not match schema'],
  ])('%s becomes AiUnavailableError (the patient sees a fallback)', async (_label, response, reason) => {
    fetchMock.mockResolvedValue(json(response));
    const err = await provider().intakeTurn('ctx', [{ role: 'user', text: 'hi' }]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiUnavailableError);
    expect((err as Error).message).toBe(reason);
  });

  it.each([
    ['rate limits', 429],
    ['server errors', 500],
  ])('%s become AiUnavailableError', async (_label, status) => {
    fetchMock.mockResolvedValue(json({ type: 'error', error: { type: 'api_error', message: 'busy' } }, status));
    await expect(provider().intakeTurn('ctx', [{ role: 'user', text: 'hi' }])).rejects.toBeInstanceOf(AiUnavailableError);
  });

  it('a network failure becomes AiUnavailableError', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    await expect(provider().intakeTurn('ctx', [{ role: 'user', text: 'hi' }])).rejects.toBeInstanceOf(AiUnavailableError);
  });
});

describe('error reporting (Sentry)', () => {
  it('removes bodies, cookies, query strings and secret headers, and keeps only id and role', () => {
    const event = scrubEvent({
      type: undefined,
      request: {
        url: 'https://api.smartdoc.ng/api/v1/files/f1?sig=abc',
        data: { message: 'My chest hurts' },
        cookies: { rt: 'x' },
        query_string: 'sig=abc',
        headers: { Authorization: 'Bearer t', 'X-Support-Token': 'x', 'x-paystack-signature': 's', 'content-type': 'application/json' },
      },
      user: { id: 'u-1', email: 'ada@test.ng', ip_address: '1.2.3.4', role: 'PATIENT' },
    });
    expect(event.request).toEqual({ url: 'https://api.smartdoc.ng/api/v1/files/f1', headers: { 'content-type': 'application/json' } });
    expect(event.user).toEqual({ id: 'u-1', role: 'PATIENT' });
    expect(scrubEvent({ type: undefined, user: { id: 'u-2' } }).user).toEqual({ id: 'u-2' });
  });

  it('breadcrumbs keep the path only', () => {
    expect(scrubBreadcrumb({ data: { url: 'https://x/files/1?sig=abc', method: 'GET' } }).data).toEqual({ url: 'https://x/files/1', method: 'GET' });
    expect(scrubBreadcrumb({ message: 'no data' })).toEqual({ message: 'no data' });
  });

  it('reporting is a no-op when Sentry is off (tests, development)', () => {
    expect(() => reportError(new Error('boom'), { requestId: 'r1', user: { id: 'u', role: 'PATIENT' } })).not.toThrow();
  });
});
