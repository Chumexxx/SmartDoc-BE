import { badRequest, conflict, notFound } from '../../core/errors/app-error.js';
import { hospitalIdsWhere } from '../../core/access/policies.js';
import { notify } from '../notifications/notification.service.js';
import { appointmentsRepository as repo } from './appointments.repository.js';
import type { AppointmentChange } from './appointments.model.js';

/** Booking rules: future slots only, no double booking, and only the doctor records the outcome. */
export const appointmentsService = {
  async book(patientId: string, input: { slotId: string; reason?: string; encounterId?: string }) {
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
    return appt;
  },

  listMine: (userId: string, upcoming: boolean) => repo.listFor(userId, upcoming),

  async change(userId: string, id: string, status: AppointmentChange) {
    const a = await repo.findById(id);
    if (!a || (a.patientId !== userId && a.doctorId !== userId)) throw notFound('Appointment');
    if (status !== 'CANCELLED' && a.doctorId !== userId) throw badRequest('Only the doctor can mark this');
    if (a.status !== 'BOOKED') throw badRequest('This appointment can no longer be changed');
    const updated = await repo.setStatus(a.id, status);
    if (status === 'CANCELLED') {
      const other = a.patientId === userId ? a.doctorId : a.patientId;
      await notify([other], { type: 'appointment.cancelled', title: 'Appointment cancelled', body: 'An appointment was cancelled.', data: { appointmentId: a.id } });
    }
    return updated;
  },
};
