import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { clinicalSummary } from '../integrations/llm.client.js';
import { encounterSummaryDto, triageDto, triageLevelEnum } from './encounters.dto.js';
import { patientProfileDto } from './patients.dto.js';
import { personDto, toPersonDto } from './users.dto.js';
import { rxInclude } from '../models/clinical.model.js';

const idParam = z.object({ id: z.uuid() });
const ok = z.object({ ok: z.literal(true) });

export const queueItemDto = z.object({
  encounterId: z.string(),
  handoffId: z.string(),
  triageLevel: triageLevelEnum,
  slaDeadline: z.string(),
  overdue: z.boolean(),
  escalationCount: z.number(),
  waitingSince: z.string(),
  chiefComplaint: z.string().nullable(),
  title: z.string(),
  language: z.string(),
  patient: z.object({ firstName: z.string(), ageYears: z.number().nullable(), sex: z.string().nullable() }),
  targetedToMyHospital: z.boolean(),
});

export const summaryDto = z.object({
  id: z.string(),
  content: clinicalSummary,
  modelVersion: z.string().nullable(),
  approvedAt: z.string().nullable(),
  createdAt: z.string(),
  triageHistory: z.array(triageDto),
});

export const prescriptionItemInput = z.object({
  drugName: z.string().trim().min(1).max(150),
  strength: z.string().trim().max(50).optional(),
  dose: z.string().trim().min(1).max(100),
  route: z.string().trim().max(50).optional(),
  frequency: z.string().trim().min(1).max(100),
  durationDays: z.number().int().min(1).max(365).optional(),
  /** Structured schedule so the patient gets reminders (needs durationDays): 1 = 08:00, 2 = 08:00 and 20:00, up to 4 a day. */
  timesPerDay: z.number().int().min(1).max(4).optional(),
  instructions: z.string().trim().max(500).optional(),
});
export const prescriptionDto = z.object({
  id: z.string(),
  encounterId: z.string(),
  doctor: personDto,
  issuedAt: z.string(),
  revokedAt: z.string().nullable(),
  notes: z.string().nullable(),
  items: z.array(prescriptionItemInput.extend({ id: z.string(), strength: z.string().nullable(), route: z.string().nullable(), durationDays: z.number().nullable(), instructions: z.string().nullable(), timesPerDay: z.number().nullable() })),
  remindersEnabled: z.boolean(),
});
export const toPrescriptionDto = (r: Prisma.PrescriptionGetPayload<{ include: typeof rxInclude }>) => ({
  id: r.id,
  encounterId: r.encounterId,
  doctor: toPersonDto(r.doctor),
  issuedAt: r.issuedAt.toISOString(),
  revokedAt: r.revokedAt?.toISOString() ?? null,
  notes: r.notes,
  items: r.items.map((i) => ({ id: i.id, drugName: i.drugName, strength: i.strength, dose: i.dose, route: i.route, frequency: i.frequency, durationDays: i.durationDays, instructions: i.instructions, timesPerDay: i.timesPerDay })),
  remindersEnabled: r.remindersEnabled,
});

export const recordingStateDto = z.object({
  callId: z.string(),
  /** Whether this server can record calls at all. */
  available: z.boolean(),
  status: z.enum(['OFF', 'REQUESTED', 'DECLINED', 'RECORDING', 'PROCESSING', 'SAVED', 'FAILED']),
  /** Who asked to record (their asking is their consent); the other person must agree. */
  requestedById: z.string().nullable(),
});
export const callTokenDto = z.object({ callId: z.string(), roomName: z.string(), type: z.enum(['AUDIO', 'VIDEO']), url: z.string(), token: z.string(), recording: recordingStateDto });
export const basisEnum = z.enum(['SELF', 'TREATING_DOCTOR', 'CARE_TEAM', 'PENDING_CASE', 'HOSPITAL_CONSENT']);

// ─── Contracts ─────────────────────────────────────────────────────────────

export const queueContract = { response: z.array(queueItemDto) };
export const acceptContract = { params: idParam, response: z.object({ status: z.enum(['AWAITING_PAYMENT', 'WITH_DOCTOR']), feeKobo: z.number() }) };
export const getSummary = { params: idParam, query: z.object({ regenerate: z.coerce.boolean().default(false) }), response: summaryDto.nullable() };
export const approveSummary = { params: idParam, body: z.object({ content: clinicalSummary }).strict(), response: summaryDto };
export const overrideTriage = { params: idParam, body: z.object({ level: triageLevelEnum, rationale: z.string().trim().min(3).max(1000) }).strict(), response: ok };
export const issuePrescription = { params: idParam, body: z.object({ items: z.array(prescriptionItemInput).min(1).max(20), notes: z.string().trim().max(1000).optional() }).strict(), response: prescriptionDto };
export const encounterPrescriptions = { params: idParam, response: z.array(prescriptionDto) };
export const myPrescriptions = { response: z.array(prescriptionDto) };
export const prescriptionPdf = { params: idParam };
export const revokePrescription = { params: idParam, response: ok };
export const startCall = { params: idParam, body: z.object({ type: z.enum(['AUDIO', 'VIDEO']) }).strict(), response: callTokenDto };
export const joinCall = { params: idParam, response: callTokenDto };
export const endCall = { params: idParam, response: ok };
export const requestRecording = { params: idParam, response: recordingStateDto };
export const respondToRecording = { params: idParam, body: z.object({ agree: z.boolean() }).strict(), response: recordingStateDto };
export const stopRecording = { params: idParam, response: recordingStateDto };
export const myPatients = {
  query: z.object({ q: z.string().trim().max(100).optional() }),
  response: z.array(
    z.object({
      id: z.string(),
      firstName: z.string(),
      lastName: z.string(),
      ageYears: z.number().nullable(),
      sex: z.string().nullable(),
      basis: basisEnum,
      lastSeenAt: z.string().nullable(),
      lastTriageLevel: triageLevelEnum.nullable(),
      consultations: z.number(),
    }),
  ),
};
export const patientRecord = {
  params: idParam,
  response: z.object({
    patient: personDto,
    basis: basisEnum,
    basisLabel: z.string(),
    /** When this access ends on its own (care window); null = ongoing consultation or patient consent */
    accessUntil: z.string().nullable(),
    profile: patientProfileDto.nullable(),
    encounters: z.array(encounterSummaryDto.extend({ summary: clinicalSummary.nullable(), summaryApproved: z.boolean(), triage: z.array(triageDto) })),
    prescriptions: z.array(prescriptionDto),
    appointments: z.array(z.object({ id: z.string(), startsAt: z.string(), status: z.string(), doctorName: z.string(), reason: z.string().nullable() })),
  }),
};
