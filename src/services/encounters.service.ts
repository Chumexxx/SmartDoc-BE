import type { Encounter, Prisma } from '@prisma/client';
import { env } from '../config/env.js';
import { badRequest, forbidden, notFound, unavailable } from '../errors/app-error.js';
import { isEncounterParticipant, loadAccessibleEncounter } from '../security/policies.js';
import type { AuthContext } from '../middleware/auth.middleware.js';
import { emitToEncounter } from '../realtime/socket.js';
import { runIntake } from './ai.service.js';
import { getStt } from '../integrations/stt.client.js';
import { getTts } from '../integrations/tts.client.js';
import { logger } from '../utils/logger.js';
import { reportError } from '../integrations/sentry.js';
import { decryptNullable } from '../security/crypto.js';
import { speakable } from '../rules/speech.rules.js';
import { requestDoctor } from './handoffs.service.js';
import { AUDIO_TYPES, IMAGE_TYPES, VIDEO_TYPES, putObject, signFileUrl, sniffType } from '../integrations/storage.js';
import { postMessage, systemMessage } from './messages.service.js';
import { toEncounterSummary, toMessageDto, toTriageDto } from '../dtos/encounters.dto.js';
import { encountersRepository as repo } from '../repositories/encounters.repository.js';
import type { RequestMeta } from '../models/request.model.js';
import { audit } from './audit.service.js';
import { GREETING, MAX_OPEN_CONSULTATIONS, MEDIA_MAX_MB, type MediaKind } from '../models/encounters.model.js';

type Lang = 'en' | 'pcm' | 'yo' | 'ha' | 'ig';
type Sent = Awaited<ReturnType<typeof postMessage>>;

/** Who may post: the two participants; the doctor only once the consultation is open (paid or emergency). */
function assertCanPost(auth: AuthContext, e: Encounter) {
  if (!isEncounterParticipant(auth, e)) throw forbidden();
  if (e.status === 'CLOSED') throw badRequest('This consultation is closed');
  if (e.doctorId === auth.userId && e.status !== 'WITH_DOCTOR') throw forbidden('The consultation opens once payment is complete');
}

/** After a patient's message, the AI takes its turn (until a doctor joins). */
async function afterSend(e: Encounter, isPatient: boolean, message: Sent, aiInput: string | null) {
  if (!isPatient) return { message, aiMessage: null, emergency: false, triageLevel: e.triageLevel };
  const outcome = await runIntake(e.id, aiInput);
  return { message, aiMessage: outcome.aiMessage, emergency: outcome.emergency, triageLevel: outcome.triageLevel };
}

export const encountersService = {
  /** The detail shape every consultation screen uses. */
  async detail(encounterId: string, viewerId: string) {
    const e = await repo.findDetail(encounterId);
    const isPatient = e.patientId === viewerId;
    const isDoctor = e.doctorId === viewerId;
    const payment = e.payments[0];
    return {
      ...toEncounterSummary(e),
      latestTriage: e.triages[0] ? toTriageDto(e.triages[0]) : null,
      payment: payment ? { status: payment.status, amountKobo: payment.amountKobo, reference: payment.reference } : null,
      feeKobo: e.status === 'AWAITING_PAYMENT' ? (e.hospital?.consultationFeeKobo ?? env.DEFAULT_CONSULTATION_FEE_KOBO) : null,
      closedAt: e.closedAt?.toISOString() ?? null,
      canMessage: e.status !== 'CLOSED' && (isPatient || (isDoctor && e.status === 'WITH_DOCTOR')),
    };
  },

  async start(meta: RequestMeta, patientId: string, input: { channel: 'WEB' | 'MOBILE' | 'WHATSAPP'; language?: Lang }) {
    const user = await repo.findUser(patientId);
    const language = input.language ?? user.preferredLanguage;
    if ((await repo.countOpenFor(patientId)) >= MAX_OPEN_CONSULTATIONS) throw badRequest('You have several open consultations. Close one before starting another.');
    const e = await repo.create({ patientId, channel: input.channel, language });
    await postMessage({ encounterId: e.id, senderType: 'AI', text: GREETING[language] ?? GREETING.en! });
    await audit(meta, { action: 'encounter.create', resourceType: 'encounter', resourceId: e.id, patientId });
    return this.detail(e.id, patientId);
  },

  async listMine(auth: AuthContext, q: { page: number; pageSize: number; status?: Encounter['status']; active?: boolean }) {
    // Patients see their own consultations; doctors those assigned to them; nobody else lists consultations here.
    const owner: Prisma.EncounterWhereInput = auth.role === 'PATIENT' ? { patientId: auth.userId } : auth.role === 'DOCTOR' ? { doctorId: auth.userId } : { id: '00000000-0000-0000-0000-000000000000' };
    const where: Prisma.EncounterWhereInput = {
      ...owner,
      ...(q.status ? { status: q.status } : {}),
      ...(q.active === true ? { status: { not: 'CLOSED' } } : q.active === false ? { status: 'CLOSED' } : {}),
    };
    return (await repo.list(where, { skip: (q.page - 1) * q.pageSize, take: q.pageSize })).map(toEncounterSummary);
  },

  /** One consultation. Every read is recorded against the patient. */
  async get(auth: AuthContext, meta: RequestMeta, id: string) {
    const e = await loadAccessibleEncounter(auth, id);
    await audit(meta, { action: 'encounter.read', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return this.detail(e.id, auth.userId);
  },

  async messages(auth: AuthContext, meta: RequestMeta, id: string, after: string | undefined, limit: number) {
    const e = await loadAccessibleEncounter(auth, id);
    const messages = (await repo.messages(e.id, after ? new Date(after) : undefined, limit)).map(toMessageDto);
    await audit(meta, { action: 'encounter.messages.read', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return messages;
  },

  async sendText(auth: AuthContext, meta: RequestMeta, id: string, input: { text: string; idempotencyKey?: string }) {
    const e = await loadAccessibleEncounter(auth, id);
    assertCanPost(auth, e);
    if (input.idempotencyKey) {
      const dup = await repo.findByIdempotencyKey(e.id, input.idempotencyKey);
      // A retry of a message that already arrived (offline outbox): same answer, nothing new to record.
      if (dup) return { message: toMessageDto(dup), aiMessage: null, emergency: false, triageLevel: e.triageLevel };
    }
    const isPatient = e.patientId === auth.userId;
    const message = await postMessage({ encounterId: e.id, senderType: isPatient ? 'PATIENT' : 'DOCTOR', senderId: auth.userId, text: input.text, idempotencyKey: input.idempotencyKey });
    const result = await afterSend(e, isPatient, message, input.text);
    await audit(meta, { action: 'encounter.message.create', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return result;
  },

  async sendAttachment(auth: AuthContext, meta: RequestMeta, id: string, file: Express.Multer.File | undefined, input: { kind: MediaKind; durationSec?: number; idempotencyKey?: string }) {
    const e = await loadAccessibleEncounter(auth, id);
    assertCanPost(auth, e);
    if (!file) throw badRequest('Attach a file');
    if (input.idempotencyKey) {
      const dup = await repo.findByIdempotencyKey(e.id, input.idempotencyKey);
      if (dup) return { message: toMessageDto(dup), aiMessage: null, emergency: false, triageLevel: e.triageLevel };
    }
    if (file.size > MEDIA_MAX_MB[input.kind] * 1024 * 1024) {
      throw badRequest(`This ${input.kind === 'image' ? 'photo' : input.kind === 'voice' ? 'voice note' : 'video'} is too large (max ${MEDIA_MAX_MB[input.kind]} MB)`);
    }
    const mimeType = await sniffType(file, input.kind === 'voice' ? AUDIO_TYPES : input.kind === 'video' ? VIDEO_TYPES : IMAGE_TYPES);
    const attachment = await repo.createAttachment({ ownerId: auth.userId, encounterId: e.id, storageKey: await putObject(file.buffer), mimeType, sizeBytes: file.size, durationSec: input.durationSec });
    const isPatient = e.patientId === auth.userId;
    const transcript =
      input.kind === 'voice'
        ? await getStt()
            .transcribe(file.buffer, mimeType, e.language)
            .catch((err: unknown) => {
              // Never fatal: the voice note is kept, doctors can play it, and the AI asks the patient to type instead.
              logger.error({ err, encounterId: e.id }, 'Transcription failed');
              reportError(err, { extra: { feature: 'stt', provider: getStt().name } });
              return null;
            })
        : null;
    const message = await postMessage({
      encounterId: e.id,
      senderType: isPatient ? 'PATIENT' : 'DOCTOR',
      senderId: auth.userId,
      type: input.kind === 'voice' ? 'VOICE_NOTE' : input.kind === 'video' ? 'VIDEO' : 'IMAGE',
      transcript,
      attachmentId: attachment.id,
      idempotencyKey: input.idempotencyKey,
    });
    const result = await afterSend(e, isPatient, message, transcript);
    await audit(meta, { action: 'encounter.attachment.create', resourceType: 'attachment', resourceId: attachment.id, patientId: e.patientId });
    return result;
  },

  /** Which voice features are switched on, so the apps can offer talk mode and natural voices. */
  voiceCapabilities() {
    return { transcription: getStt().name !== 'none', speech: getTts().name !== 'none' };
  },

  /**
   * A reply read aloud in the consultation's language, for patients who can't read or prefer listening. Generated
   * once, stored encrypted like any other media, and returned as a short-lived signed link.
   */
  async speech(auth: AuthContext, meta: RequestMeta, id: string, messageId: string) {
    const e = await loadAccessibleEncounter(auth, id);
    const m = await repo.findMessage(e.id, messageId);
    if (!m) throw notFound('Message');
    const text = m.senderType === 'PATIENT' ? null : decryptNullable(m.bodyEnc);
    if (!text) throw badRequest('Only replies with text can be read aloud');
    let attachmentId = m.speechAttachmentId;
    if (!attachmentId) {
      const audio = await getTts()
        .speak(speakable(text), e.language)
        .catch((err: unknown) => {
          logger.error({ err, encounterId: e.id }, 'Speech generation failed');
          reportError(err, { extra: { feature: 'tts', provider: getTts().name } });
          return null;
        });
      if (!audio) throw unavailable('SPEECH_UNAVAILABLE', 'Natural voice is not available right now');
      const a = await repo.createAttachment({ ownerId: auth.userId, encounterId: e.id, storageKey: await putObject(audio.data), mimeType: audio.mimeType, sizeBytes: audio.data.length });
      attachmentId = await repo.setSpeech(m.id, a.id);
    }
    await audit(meta, { action: 'encounter.message.speech', resourceType: 'message', resourceId: m.id, patientId: e.patientId });
    return signFileUrl(attachmentId, auth.userId);
  },

  async markRead(auth: AuthContext, id: string) {
    const e = await loadAccessibleEncounter(auth, id);
    if (!isEncounterParticipant(auth, e)) return { ok: true as const };
    const now = new Date();
    await repo.markReadExcept(e.id, auth.userId, now);
    emitToEncounter(e.id, 'message:read', { encounterId: e.id, readerId: auth.userId, at: now.toISOString() });
    return { ok: true as const };
  },

  /**
   * The patient chooses the language the assistant replies in (English, Pidgin, Yoruba, Hausa, Igbo). Only the
   * conversation changes; the app itself stays in English. Also remembered for their next consultation.
   */
  async setLanguage(auth: AuthContext, meta: RequestMeta, id: string, language: Lang) {
    const e = await loadAccessibleEncounter(auth, id);
    if (e.patientId !== auth.userId) throw forbidden('Only the patient can choose the conversation language');
    if (e.status === 'CLOSED') throw badRequest('This consultation is closed');
    await repo.setLanguage(e.id, e.patientId, language);
    emitToEncounter(e.id, 'encounter:updated', { id: e.id, language });
    await audit(meta, { action: 'encounter.language', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId, metadata: { language } });
    return { ok: true as const, language };
  },

  async requestDoctor(auth: AuthContext, meta: RequestMeta, id: string) {
    const e = await loadAccessibleEncounter(auth, id);
    if (e.patientId !== auth.userId) throw forbidden();
    if (e.status !== 'AI_INTAKE') throw badRequest('A doctor has already been requested');
    await requestDoctor(e, e.triageLevel ?? 'GREEN', 'Patient asked for a doctor');
    await systemMessage(e.id, "We're finding a doctor for you. You'll be notified when they join.");
    await audit(meta, { action: 'encounter.request_doctor', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return { ok: true as const };
  },

  async close(auth: AuthContext, meta: RequestMeta, id: string, reason?: string) {
    const e = await loadAccessibleEncounter(auth, id);
    if (!isEncounterParticipant(auth, e)) throw forbidden();
    if (e.status === 'CLOSED') return { ok: true as const };
    await repo.close(e.id, reason);
    await systemMessage(e.id, e.patientId === auth.userId ? 'You closed this consultation.' : 'The doctor closed this consultation.');
    emitToEncounter(e.id, 'encounter:updated', { id: e.id, status: 'CLOSED' });
    await audit(meta, { action: 'encounter.close', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return { ok: true as const };
  },
};
