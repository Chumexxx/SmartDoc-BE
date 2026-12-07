import { afterEach, describe, expect, it, vi } from 'vitest';
import { spitchTranscribe } from '../src/integrations/spitch.js';

afterEach(() => vi.unstubAllGlobals());

describe('voice notes are transcribed in whatever language the patient speaks', () => {
  it('sends no language to Spitch, so it detects Igbo, Hausa, Yoruba, Pidgin or English itself', async () => {
    let sent: FormData | null = null;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      sent = init.body as FormData;
      return new Response(JSON.stringify({ request_id: 'r1', text: 'Afọ na-afụ m ụfụ', detected_language: 'ig' }), { status: 200 });
    });
    const text = await spitchTranscribe(Buffer.from('OggS'), 'audio/ogg');
    expect(text).toBe('Afọ na-afụ m ụfụ');
    expect(sent!.has('content')).toBe(true);
    expect(sent!.has('language')).toBe(false);
  });
});
