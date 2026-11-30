import { z } from 'zod';
import { idParam } from '../../core/http/define-route.js';
import { personDto, toPersonDto } from '../users/user.dto.js';
import type { AppointmentWithPeople } from './appointments.model.js';

export const appointmentDto = z.object({
  id: z.string(),
  patient: personDto,
  doctor: personDto,
  hospitalId: z.string().nullable(),
  encounterId: z.string().nullable(),
  startsAt: z.string(),
  endsAt: z.string(),
  reason: z.string().nullable(),
  status: z.enum(['BOOKED', 'CANCELLED', 'COMPLETED', 'NO_SHOW']),
});

export const toAppointmentDto = (a: AppointmentWithPeople): z.input<typeof appointmentDto> => ({
  id: a.id,
  patient: toPersonDto(a.patient),
  doctor: toPersonDto(a.doctor),
  hospitalId: a.hospitalId,
  encounterId: a.encounterId,
  startsAt: a.startsAt.toISOString(),
  endsAt: a.endsAt.toISOString(),
  reason: a.reason,
  status: a.status,
});

// ─── Contracts ─────────────────────────────────────────────────────────────

export const bookAppointment = {
  body: z.object({ slotId: z.uuid(), reason: z.string().trim().max(300).optional(), encounterId: z.uuid().optional() }).strict(),
  response: appointmentDto,
};
export const listAppointments = {
  query: z.object({ upcoming: z.coerce.boolean().default(true) }),
  response: z.array(appointmentDto),
};
export const changeAppointment = {
  params: idParam,
  body: z.object({ status: z.enum(['CANCELLED', 'COMPLETED', 'NO_SHOW']) }).strict(),
  response: appointmentDto,
};
