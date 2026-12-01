import { badRequest, conflict, notFound } from '../errors/app-error.js';
import { hospitalIdsWhere } from '../security/policies.js';
import { notify } from './notifications.service.js';
import { appointmentsRepository as repo } from '../repositories/appointments.repository.js';
import type { AppointmentChange } from '../models/appointments.model.js';
import { toAppointmentDto } from '../dtos/appointments.dto.js';
import type { RequestMeta } from '../models/request.model.js';
import { audit } from './audit.service.js';

/** Booking rules: future slots only, no double booking, and only the doctor records the outcome. */
export const appointmentsService = {
  async book(meta: RequestMeta, patientId: string, input: { slotId: string; reason?: string; encounterId?: string }) {
    const slot = await repo.findSlot(input.slotId);
    if (!slot || slot.startsAt < new Date()) throw notFound('Slot');
    if (input.encounterId && !(await repo.patientOwnsEncounter(input.encounterId, patientId))) throw badRequest('Unknown consultation');
    const hospitals = await hospitalIdsWhere(slot.doctorId, ['DOCTOR']);
    const appt = await repo.bookIfFree({
      patientId,
      doctorId: slot.doctorId,
      hospitalId: hospitals[0] ?? null,
      encounterId: input.encounterId,
      startsAt: slot.startsAt,
      endsAt: slot.endsAt,
      reason: input.reason,
    });
    if (!appt) throw conflict('That time has just been booked. Pick another slot.');
    await notify([slot.doctorId], {
      type: 'appointment.booked',
      title: 'New appointment',
      body: `Booked for ${slot.startsAt.toLocaleString('en-NG', { timeZone: 'Africa/Lagos' })}.`,
      data: { appointmentId: appt.id },
    });
    await audit(meta, { action: 'appointment.book', resourceType: 'appointment', resourceId: appt.id, patientId });
    return toAppointmentDto(appt);
  },

  listMine: async (userId: string, upcoming: boolean) => (await repo.listFor(userId, upcoming)).map(toAppointmentDto),

  async change(meta: RequestMeta, userId: string, id: string, status: AppointmentChange) {
    const a = await repo.findById(id);
    if (!a || (a.patientId !== userId && a.doctorId !== userId)) throw notFound('Appointment');
    if (status !== 'CANCELLED' && a.doctorId !== userId) throw badRequest('Only the doctor can mark this');
    if (a.status !== 'BOOKED') throw badRequest('This appointment can no longer be changed');
    const updated = await repo.setStatus(a.id, status);
    if (status === 'CANCELLED') {
      const other = a.patientId === userId ? a.doctorId : a.patientId;
      await notify([other], { type: 'appointment.cancelled', title: 'Appointment cancelled', body: 'An appointment was cancelled.', data: { appointmentId: a.id } });
    }
    await audit(meta, { action: `appointment.${status.toLowerCase()}`, resourceType: 'appointment', resourceId: a.id, patientId: a.patientId });
    return toAppointmentDto(updated);
  },
};
