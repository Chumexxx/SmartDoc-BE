import type { Language } from '@prisma/client';
import { env } from '../config/env.js';
import { spitchTranscribe } from './spitch.js';

/**
 * Speech-to-text for patients' voice notes, so a patient who can't type can talk to the AI.
 * STT_PROVIDER=spitch transcribes Nigerian English, Pidgin, Yoruba, Hausa and Igbo. With no provider, voice notes
 * are still stored and played back to doctors, and the AI asks the patient to type a short summary, so triage is
 * never blocked on transcription.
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

class SpitchStt implements SttProvider {
  readonly name = 'spitch';
  /** The language hint is ignored on purpose: Spitch detects the spoken language itself. */
  transcribe(audio: Buffer, mimeType: string) {
    return spitchTranscribe(audio, mimeType);
  }
}

let stt: SttProvider = env.STT_PROVIDER === 'spitch' && env.SPITCH_API_KEY ? new SpitchStt() : new NoTranscription();
export const getStt = () => stt;
export const setStt = (p: SttProvider) => {
  stt = p;
};
