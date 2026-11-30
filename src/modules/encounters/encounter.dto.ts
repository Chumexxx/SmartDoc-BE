import { z } from 'zod';
import type { Attachment, Encounter, Message, TriageAssessment, User } from '@prisma/client';
import { decryptNullable } from '../../core/security/crypto.js';
import { personDto, toPersonDto, languageEnum } from '../users/user.dto.js';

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
