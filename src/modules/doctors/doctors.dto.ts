import { z } from 'zod';
import { idParam } from '../../core/http/define-route.js';

const languageEnum = z.enum(['en', 'pcm', 'yo', 'ha', 'ig']);

export const doctorCardDto = z.object({
  id: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  specialty: z.string().nullable(),
  languages: z.array(z.string()),
  hospitals: z.array(z.object({ id: z.string(), name: z.string() })),
  onDuty: z.boolean(),
});
export const slotDto = z.object({ id: z.string(), startsAt: z.string(), endsAt: z.string(), booked: z.boolean() });
export const myHospitalDto = z.object({
  hospitalId: z.string(),
  name: z.string(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  active: z.boolean(),
  joinedAt: z.string(),
  endedAt: z.string().nullable(),
  endedBy: z.enum(['HOSPITAL', 'DOCTOR', 'ADMIN']).nullable(),
  endReason: z.string().nullable(),
  openConsultations: z.number(),
});

// ─── Contracts ─────────────────────────────────────────────────────────────

export const setDuty = { body: z.object({ onDuty: z.boolean() }).strict(), response: z.object({ onDuty: z.boolean() }) };
export const updateDoctorProfile = {
  body: z
    .object({ specialty: z.string().trim().max(100), bio: z.string().trim().max(1000), yearsOfExperience: z.number().int().min(0).max(70), languages: z.array(languageEnum).max(5) })
    .partial()
    .strict(),
  response: z.object({ ok: z.literal(true) }),
};
export const listDoctors = { query: z.object({ hospitalId: z.uuid().optional(), specialty: z.string().trim().max(100).optional() }), response: z.array(doctorCardDto) };
export const doctorAvailability = { params: idParam, response: z.array(slotDto) };
export const addSlots = {
  body: z.object({ slots: z.array(z.object({ startsAt: z.iso.datetime(), endsAt: z.iso.datetime() })).min(1).max(100) }).strict(),
  response: z.object({ created: z.number() }),
};
export const removeSlot = { params: idParam };
export const myHospitals = { response: z.array(myHospitalDto) };
export const resignHospital = {
  params: z.object({ hospitalId: z.uuid() }),
  body: z.object({ reason: z.string().trim().max(500).optional() }).strict(),
  response: z.object({ ok: z.literal(true), requeued: z.number() }),
};
