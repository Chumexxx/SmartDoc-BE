import { z } from 'zod';
import type { Attachment, Encounter, Message, TriageAssessment, User } from '@prisma/client';
import { decryptNullable } from '../security/crypto.js';
import { personDto, toPersonDto, languageEnum } from './users.dto.js';

export const triageLevelEnum = z.enum(['RED', 'ORANGE', 'YELLOW', 'GREEN']);
export const encounterStatusEnum = z.enum(['AI_INTAKE', 'AWAITING_DOCTOR', 'AWAITING_PAYMENT', 'WITH_DOCTOR', 'CLOSED']);

export const triageDto = z.object({
  level: triageLevelEnum,
  redFlags: z.array(z.string()),
  rationale: z.string(),
  source: z.string(),
  createdAt: z.string(),
});
export const toTriageDto = (t: TriageAssessment) => ({
  level: t.level,
  redFlags: t.redFlags,
  rationale: t.rationale,
  source: t.source,
  createdAt: t.createdAt.toISOString(),
});

export const encounterSummaryDto = z.object({
  id: z.string(),
  title: z.string(),
  status: encounterStatusEnum,
  triageLevel: triageLevelEnum.nullable(),
  chiefComplaint: z.string().nullable(),
  language: languageEnum,
  patient: personDto,
  doctor: personDto.nullable(),
  hospitalId: z.string().nullable(),
  createdAt: z.string(),
  lastMessageAt: z.string().nullable(),
});
export type EncounterSummaryDto = z.input<typeof encounterSummaryDto>;

export type EncounterWithPeople = Encounter & {
  patient: Pick<User, 'id' | 'firstName' | 'lastName' | 'role'>;
  doctor: Pick<User, 'id' | 'firstName' | 'lastName' | 'role'> | null;
};

export const personSelect = { select: { id: true, firstName: true, lastName: true, role: true } } as const;
export const encounterPeopleInclude = { patient: personSelect, doctor: personSelect } as const;

export function toEncounterSummary(e: EncounterWithPeople): EncounterSummaryDto {
  return {
    id: e.id,
    title: e.title,
    status: e.status,
    triageLevel: e.triageLevel,
    chiefComplaint: e.chiefComplaint,
    language: e.language,
    patient: toPersonDto(e.patient),
    doctor: e.doctor ? toPersonDto(e.doctor) : null,
    hospitalId: e.hospitalId,
    createdAt: e.createdAt.toISOString(),
    lastMessageAt: e.lastMessageAt?.toISOString() ?? null,
  };
}

export const messageDto = z.object({
  id: z.string(),
  encounterId: z.string(),
  senderType: z.enum(['PATIENT', 'AI', 'DOCTOR', 'SYSTEM']),
  senderId: z.string().nullable(),
  type: z.enum(['TEXT', 'VOICE_NOTE', 'IMAGE', 'VIDEO', 'FILE']),
  text: z.string().nullable(),
  transcript: z.string().nullable(),
  attachment: z
    .object({ id: z.string(), mimeType: z.string(), sizeBytes: z.number(), durationSec: z.number().nullable() })
    .nullable(),
  idempotencyKey: z.string().nullable(),
  readAt: z.string().nullable(),
  createdAt: z.string(),
});
export type MessageDto = z.input<typeof messageDto>;

export function toMessageDto(m: Message & { attachment?: Attachment | null }): MessageDto {
  return {
    id: m.id,
    encounterId: m.encounterId,
    senderType: m.senderType,
    senderId: m.senderId,
    type: m.type,
    text: decryptNullable(m.bodyEnc),
    transcript: decryptNullable(m.transcriptEnc),
    attachment: m.attachment
      ? { id: m.attachment.id, mimeType: m.attachment.mimeType, sizeBytes: m.attachment.sizeBytes, durationSec: m.attachment.durationSec }
      : null,
    idempotencyKey: m.idempotencyKey,
    readAt: m.readAt?.toISOString() ?? null,
    createdAt: m.createdAt.toISOString(),
  };
}

// ─── Contracts ─────────────────────────────────────────────────────────────

export const encounterDetailDto = encounterSummaryDto.extend({
  latestTriage: triageDto.nullable(),
  payment: z.object({ status: z.enum(['PENDING', 'SUCCESS', 'FAILED', 'WAIVED']), amountKobo: z.number(), reference: z.string() }).nullable(),
  feeKobo: z.number().nullable(),
  closedAt: z.string().nullable(),
  canMessage: z.boolean(),
});
export const sendResultDto = z.object({ message: messageDto, aiMessage: messageDto.nullable(), emergency: z.boolean(), triageLevel: triageLevelEnum.nullable() });
const idParam = z.object({ id: z.uuid() });

export const startEncounter = {
  body: z.object({ channel: z.enum(['WEB', 'MOBILE']).default('WEB'), language: z.enum(['en', 'pcm', 'yo', 'ha', 'ig']).optional() }).strict(),
  response: encounterDetailDto,
};
export const listEncounters = {
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
    status: encounterStatusEnum.optional(),
    active: z.coerce.boolean().optional(),
  }),
  response: z.array(encounterSummaryDto),
};
export const getEncounter = { params: idParam, response: encounterDetailDto };
export const listMessages = { params: idParam, query: z.object({ after: z.iso.datetime().optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }), response: z.array(messageDto) };
export const sendText = { params: idParam, body: z.object({ text: z.string().trim().min(1).max(4000), idempotencyKey: z.string().min(8).max(100).optional() }).strict(), response: sendResultDto };
export const sendAttachment = {
  params: idParam,
  body: z.object({ kind: z.enum(['voice', 'image', 'video']), durationSec: z.coerce.number().int().min(0).max(600).optional(), idempotencyKey: z.string().min(8).max(100).optional() }),
  response: sendResultDto,
};
export const voiceCapabilities = { response: z.object({ transcription: z.boolean(), speech: z.boolean() }) };
export const messageSpeech = {
  params: z.object({ id: z.uuid(), messageId: z.uuid() }),
  response: z.object({ url: z.string(), expiresAt: z.string() }),
};
export const setChatLanguage = {
  params: idParam,
  body: z.object({ language: z.enum(['en', 'pcm', 'yo', 'ha', 'ig']) }).strict(),
  response: z.object({ ok: z.literal(true), language: z.enum(['en', 'pcm', 'yo', 'ha', 'ig']) }),
};
export const markRead = { params: idParam, response: z.object({ ok: z.literal(true) }) };
export const requestDoctorContract = { params: idParam, response: z.object({ ok: z.literal(true) }) };
export const closeEncounter = { params: idParam, body: z.object({ reason: z.string().trim().max(300).optional() }).strict(), response: z.object({ ok: z.literal(true) }) };
