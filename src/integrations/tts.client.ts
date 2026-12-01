import type { Language } from '@prisma/client';
import { env } from '../config/env.js';
import { spitchSpeak } from './spitch.js';

/**
 * Text-to-speech, so the AI can answer out loud in the patient's language. TTS_PROVIDER=spitch uses Nigerian voices.
 * With no provider the apps fall back to the device's own voice (browser speech synthesis / expo-speech).
 */
export interface TtsProvider {
  readonly name: string;
  speak(text: string, language: Language): Promise<{ data: Buffer; mimeType: string } | null>;
}

class NoSpeech implements TtsProvider {
  readonly name = 'none';
  async speak() {
    return null;
  }
}

class SpitchTts implements TtsProvider {
  readonly name = 'spitch';
  speak(text: string, language: Language) {
    return spitchSpeak(text, language);
  }
}

let tts: TtsProvider = env.TTS_PROVIDER === 'spitch' && env.SPITCH_API_KEY ? new SpitchTts() : new NoSpeech();
export const getTts = () => tts;
export const setTts = (p: TtsProvider) => {
  tts = p;
};
