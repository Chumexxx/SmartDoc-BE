import type { Encounter, TriageLevel } from '@prisma/client';
import { aiRepository as repo } from '../repositories/ai.repository.js';
import { logger } from '../utils/logger.js';
import { decryptNullable, encryptJson } from '../security/crypto.js';
import { emitToEncounter } from '../realtime/socket.js';
import { postMessage, systemMessage } from './messages.service.js';
import { screenRedFlags } from '../rules/red-flags.rules.js';
import { AUTO_HANDOFF, mostSevere, SEVERITY } from '../models/triage.model.js';
import { requestDoctor } from './handoffs.service.js';
import { ageFrom } from '../dtos/patients.dto.js';
import { AiUnavailableError, getLlm, type ChatTurn } from '../integrations/llm.client.js';
import type { MessageDto } from '../dtos/encounters.dto.js';

const EMERGENCY_TEXT: Record<string, string> = {
  en: 'This may be an emergency. Go to the nearest hospital emergency department now or call 112. A SmartDoc doctor is being alerted to join you here.',
  pcm: 'This one fit be emergency. Abeg go the nearest hospital emergency now or call 112. We don alert SmartDoc doctor make e join you for here.',
  yo: 'Eyi le jẹ pajawiri. Lọ si ẹka pajawiri ile-iwosan ti o sunmọ ọ bayi tabi pe 112. A n pe dokita SmartDoc lati darapọ mọ ọ nibi.',
  ha: 'Wannan na iya zama gaggawa. Je sashen gaggawa na asibiti mafi kusa yanzu ko ka kira 112. Ana sanar da likitan SmartDoc ya same ka a nan.',
  ig: 'Nke a nwere ike ịbụ ihe mberede. Gaa n’ngalaba mberede nke ụlọ ọgwụ kacha nso ugbu a ma ọ bụ kpọọ 112. A na-akpọ dọkịta SmartDoc ka ọ sonyere gị ebe a.',
};
// ⚠️ Translations above are machine-drafted and must be checked by native speakers before launch.

const AI_DOWN_TEXT =
  "Our assistant is having trouble right now, so we're connecting you straight to a doctor. If your symptoms are severe, go to the nearest emergency department or call 112.";

const LANGUAGE_NAMES: Record<string, string> = { en: 'English', pcm: 'Nigerian Pidgin', yo: 'Yoruba', ha: 'Hausa', ig: 'Igbo' };

/**
 * Patient facts the AI may use. Kept short and free of identifiers (no name, phone or address).
 * `chosen`: the patient picked the reply language in the chat, so it always wins.
 */
export async function buildPatientContext(patientId: string, language: string, chosen = false): Promise<string> {
  const p = await repo.patientProfile(patientId);
  const lines = ['## About this patient (from their SmartDoc profile; may be incomplete)'];
  lines.push(
    chosen
      ? `Reply language: ${LANGUAGE_NAMES[language] ?? language}. The patient chose this in the chat: always reply in ${LANGUAGE_NAMES[language] ?? language}, even if they write in another language.`
      : `Preferred language: ${language}`,
  );
  if (p) {
    const age = ageFrom(p.dateOfBirth);
    if (age !== null) lines.push(`Age: ${age}`);
    if (p.sex) lines.push(`Sex: ${p.sex.toLowerCase()}`);
    if (p.genotype && p.genotype !== 'UNKNOWN') lines.push(`Genotype: ${p.genotype}`);
    if (p.bloodGroup) lines.push(`Blood group: ${p.bloodGroup}`);
    if (p.state) lines.push(`State: ${p.state}`);
    lines.push(`Allergies: ${p.allergies.map((a) => `${a.substance}${a.reaction ? ` (${a.reaction})` : ''}`).join(', ') || 'none recorded'}`);
    lines.push(`Current medicines: ${p.medications.map((m) => [m.name, m.dose, m.frequency].filter(Boolean).join(' ')).join(', ') || 'none recorded'}`);
    lines.push(`Known conditions: ${p.conditions.map((c) => c.name).join(', ') || 'none recorded'}`);
  }
  return lines.join('\n');
}

async function loadHistory(encounterId: string): Promise<ChatTurn[]> {
  const messages = await repo.conversation(encounterId);
  const turns: ChatTurn[] = [];
  for (const m of messages) {
    const text = decryptNullable(m.bodyEnc) ?? decryptNullable(m.transcriptEnc);
    if (m.senderType === 'PATIENT') {
      turns.push({
        role: 'user',
        text: text ?? (m.type === 'VOICE_NOTE' ? '[The patient sent a voice note that could not be transcribed. Ask them to type a short summary.]' : m.type === 'IMAGE' ? '[The patient sent a photo. You cannot see it; a doctor will review it.]' : m.type === 'VIDEO' ? '[The patient sent a video. You cannot view it; a doctor will review it.]' : '[attachment]'),
      });
    } else if (m.senderType === 'AI' && text) {
      turns.push({ role: 'assistant', text });
    } else if (m.senderType === 'DOCTOR' && text) {
      turns.push({ role: 'assistant', text: `[Doctor] ${text}` });
    }
  }
  return turns;
}

async function recordTriage(encounter: Encounter, level: TriageLevel, redFlags: string[], rationale: string, source: string, modelVersion?: string) {
  await repo.addTriage({ encounterId: encounter.id, level, redFlags, rationale, source, modelVersion });
  const final = mostSevere(encounter.triageLevel, level)!;
  if (final !== encounter.triageLevel) {
    await repo.updateEncounter(encounter.id, { triageLevel: final });
    encounter.triageLevel = final;
    emitToEncounter(encounter.id, 'encounter:updated', { id: encounter.id, triageLevel: final });
  }
  return final;
}

export interface IntakeOutcome {
  aiMessage: MessageDto | null;
  emergency: boolean;
  triageLevel: TriageLevel | null;
  handedOff: boolean;
}

/**
 * Called after a patient message is stored. Order matters for safety:
 *  1. Deterministic red-flag screen. A RED hit shows emergency instructions and pages doctors
 *     immediately, before any AI call.
 *  2. While no doctor has joined, the AI replies and re-triages using the whole conversation.
 *  3. If the AI is unavailable, the case goes straight to a doctor.
 */
export async function runIntake(encounterId: string, latestText: string | null): Promise<IntakeOutcome> {
  let encounter = await repo.encounter(encounterId);
  let emergency = false;
  let handedOff = false;

  if (latestText) {
    const screen = screenRedFlags(latestText);
    if (screen.level) {
      const wasRed = encounter.triageLevel === 'RED';
      await recordTriage(encounter, screen.level, screen.flags.map((f) => f.label), `Rule-based screen matched: ${screen.flags.map((f) => f.label).join(', ')}`, 'rules');
      if (screen.level === 'RED') {
        emergency = true;
        if (!wasRed) await systemMessage(encounterId, EMERGENCY_TEXT[encounter.language] ?? EMERGENCY_TEXT.en!);
        await requestDoctor(encounter, 'RED', 'Red-flag rule');
        handedOff = true;
      }
    }
  }

  encounter = await repo.encounter(encounterId);
  if (encounter.status !== 'AI_INTAKE' && encounter.status !== 'AWAITING_DOCTOR') {
    return { aiMessage: null, emergency, triageLevel: encounter.triageLevel, handedOff };
  }

  const llm = getLlm();
  try {
    const [context, history] = await Promise.all([buildPatientContext(encounter.patientId, encounter.language, !!encounter.languageChosenAt), loadHistory(encounterId)]);
    const result = await llm.intakeTurn(context, history);

    const aiMessage = await postMessage({ encounterId, senderType: 'AI', text: result.reply });
    await repo.updateEncounter(encounterId, {
      // Follow the language the patient writes in, unless they picked one in the chat.
      ...(encounter.languageChosenAt ? {} : { language: result.language }),
      ...(result.chief_complaint && !encounter.chiefComplaint ? { chiefComplaint: result.chief_complaint.slice(0, 200) } : {}),
      ...(result.title && encounter.title === 'New consultation' ? { title: result.title.slice(0, 80) } : {}),
    });
    if (!encounter.languageChosenAt) encounter.language = result.language;

    let level = encounter.triageLevel;
    if (result.triage_level) {
      level = await recordTriage(encounter, result.triage_level, result.red_flags, result.triage_rationale, 'ai', llm.name);
    }
    if (level && (result.request_doctor || AUTO_HANDOFF.has(level))) {
      await requestDoctor(encounter, level, result.request_doctor ? 'AI requested doctor' : 'Triage level');
      handedOff = true;
    } else if (result.request_doctor) {
      await requestDoctor(encounter, 'GREEN', 'AI requested doctor');
      handedOff = true;
    }
    return { aiMessage, emergency: emergency || level === 'RED', triageLevel: level, handedOff };
  } catch (err) {
    if (!(err instanceof AiUnavailableError)) logger.error({ err }, 'Intake turn failed');
    const level = encounter.triageLevel && SEVERITY[encounter.triageLevel] >= SEVERITY.YELLOW ? encounter.triageLevel : 'YELLOW';
    if (encounter.status === 'AI_INTAKE') {
      await systemMessage(encounterId, AI_DOWN_TEXT);
      await requestDoctor(encounter, level, 'AI unavailable');
    }
    return { aiMessage: null, emergency, triageLevel: level, handedOff: true };
  }
}

/** Structured handover note for the accepting doctor. Re-generated when called again. */
export async function generateSummary(encounterId: string) {
  const encounter = await repo.encounter(encounterId);
  const history = await loadHistory(encounterId);
  if (!history.some((t) => t.role === 'user')) return null;
  const transcript = history.map((t) => `${t.role === 'user' ? 'Patient' : 'Assistant'}: ${t.text}`).join('\n');
  const llm = getLlm();
  const content = await llm.summarise(await buildPatientContext(encounter.patientId, encounter.language), transcript);
  return repo.addSummary({ encounterId, contentEnc: encryptJson(content), modelVersion: llm.name });
}
