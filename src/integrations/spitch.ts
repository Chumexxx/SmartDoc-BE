import type { Language } from '@prisma/client';
import { env } from '../config/env.js';

/**
 * Spitch (https://spitch.app): speech recognition and synthesis built for Nigerian languages.
 *  - POST /v1/transcriptions  multipart { content, language? } → { text }
 *  - POST /v1/speech          JSON { text, voice, language?, format } → audio bytes
 *
 * Spitch takes ISO 639 codes for English, Yoruba, Hausa and Igbo. For Nigerian Pidgin the language is left out so
 * Spitch detects it, and speech uses a voice designed around Pidgin.
 */
const BASE = 'https://api.spitch.app/v1';
const TIMEOUT_MS = 30_000;

const SPITCH_LANGUAGE: Record<Language, string | undefined> = { en: 'en', yo: 'yo', ha: 'ha', ig: 'ig', pcm: undefined };
/** Default voice per language (Spitch system voices; any voice can speak any language). */
export const SPITCH_VOICES: Record<Language, string> = { en: 'lucy', pcm: 'boma', yo: 'sade', ha: 'amina', ig: 'ngozi' };

const EXT: Record<string, string> = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav', 'video/webm': 'webm', 'video/mp4': 'mp4' };

async function call(path: string, init: RequestInit) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${env.SPITCH_API_KEY}`, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    // Never include the request (it is patient audio or text); the status and Spitch's error detail are enough.
    const detail = await res.text().catch(() => '');
    throw new Error(`Spitch ${path} failed: ${res.status} ${detail.slice(0, 200)}`);
  }
  return res;
}

/**
 * Transcribe a voice note. No language is sent: Spitch detects it, so a patient can speak Igbo, Hausa, Yoruba, Pidgin
 * or English without choosing anything. The assistant then answers in the language of the transcript.
 */
export async function spitchTranscribe(audio: Buffer, mimeType: string): Promise<string | null> {
  const form = new FormData();
  form.append('content', new Blob([new Uint8Array(audio)], { type: mimeType }), `voice-note.${EXT[mimeType] ?? 'webm'}`);
  const res = await call('/transcriptions', { method: 'POST', body: form });
  const body = (await res.json()) as { text?: string };
  const text = body.text?.trim();
  return text ? text : null;
}

export async function spitchSpeak(text: string, language: Language): Promise<{ data: Buffer; mimeType: string }> {
  const lang = SPITCH_LANGUAGE[language];
  const res = await call('/speech', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, voice: SPITCH_VOICES[language], ...(lang ? { language: lang } : {}), format: 'mp3', bitrate: '64k' }),
  });
  return { data: Buffer.from(await res.arrayBuffer()), mimeType: 'audio/mpeg' };
}
