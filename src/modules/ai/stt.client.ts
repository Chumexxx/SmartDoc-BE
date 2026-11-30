import type { Language } from '@prisma/client';

/**
 * Speech-to-text seam for voice notes. To enable transcription, implement this interface for a
 * provider that handles Nigerian English, Pidgin, Yoruba, Hausa and Igbo, and return it from getStt().
 * Until then voice notes are stored and played back to doctors, and the AI asks the patient to type
 * a short summary so triage is never blocked on transcription.
 */
export interface SttProvider {
  readonly name: string;
  transcribe(audio: Buffer, mimeType: string, languageHint: Language): Promise<string | null>;
}

class NoTranscription implements SttProvider {
  readonly name = 'none';
  async transcribe() {
    return null;
  }
}

let stt: SttProvider = new NoTranscription();
export const getStt = () => stt;
export const setStt = (p: SttProvider) => {
  stt = p;
};
