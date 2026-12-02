import { z } from 'zod';
import { idParam } from './common.dto.js';

const ok = z.object({ ok: z.literal(true) });

export const followUpDto = z.object({
  id: z.string(),
  encounterId: z.string(),
  dueAt: z.string(),
  note: z.string().nullable(),
  status: z.enum(['SCHEDULED', 'SENT', 'BETTER', 'SAME', 'WORSE', 'CANCELLED']),
  sentAt: z.string().nullable(),
  respondedAt: z.string().nullable(),
  /** Opened when the patient answered "worse". */
  followUpEncounterId: z.string().nullable(),
});

export const medicineDto = z.object({
  prescriptionId: z.string(),
  doctor: z.string(),
  issuedAt: z.string(),
  remindersEnabled: z.boolean(),
  adherence: z.object({ due: z.number(), taken: z.number() }),
  items: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      instructions: z.string().nullable(),
      timesPerDay: z.number().nullable(),
      doses: z.array(z.object({ id: z.string(), dueAt: z.string(), takenAt: z.string().nullable() })),
      remaining: z.number(),
    }),
  ),
});

// ─── Patients ────────────────────────────────────────────────────────────
export const myMedicines = { response: z.array(medicineDto) };
export const markDoseTaken = { params: idParam, response: ok };
export const setReminders = { params: idParam, body: z.object({ enabled: z.boolean() }).strict(), response: z.object({ ok: z.literal(true), enabled: z.boolean() }) };
export const myFollowUps = { response: z.array(followUpDto) };
export const answerFollowUp = {
  params: idParam,
  body: z.object({ feeling: z.enum(['BETTER', 'SAME', 'WORSE']), note: z.string().trim().max(2000).optional(), channel: z.enum(['WEB', 'MOBILE']).default('WEB') }).strict(),
  response: z.object({ status: z.enum(['BETTER', 'SAME', 'WORSE']), encounterId: z.string().nullable() }),
};

// ─── Doctors ─────────────────────────────────────────────────────────────
export const scheduleFollowUp = { params: idParam, body: z.object({ afterDays: z.number().int().min(1).max(90), note: z.string().trim().max(500).optional() }).strict(), response: followUpDto };
export const encounterFollowUps = { params: idParam, response: z.array(followUpDto) };
export const cancelFollowUp = { params: idParam, response: ok };
