import type { CtxOf, ResOf } from '../routes/define-route.js';
import { audit } from '../services/audit.service.js';
import { appointmentsService } from '../services/appointments.service.js';
import { toAppointmentDto, type bookAppointment, type changeAppointment, type listAppointments } from '../dtos/appointments.dto.js';

/** HTTP layer: read the request, call the service, record the audit entry, shape the reply. */
export const appointmentsController = {
  async book({ auth, body, req }: CtxOf<typeof bookAppointment>): Promise<ResOf<typeof bookAppointment>> {
    const appt = await appointmentsService.book(auth.userId, body);
    await audit(req, { action: 'appointment.book', resourceType: 'appointment', resourceId: appt.id, patientId: auth.userId });
    return toAppointmentDto(appt);
  },

  async list({ auth, query }: CtxOf<typeof listAppointments>): Promise<ResOf<typeof listAppointments>> {
    return (await appointmentsService.listMine(auth.userId, query.upcoming)).map(toAppointmentDto);
  },

  async change({ auth, params, body, req }: CtxOf<typeof changeAppointment>): Promise<ResOf<typeof changeAppointment>> {
    const a = await appointmentsService.change(auth.userId, params.id, body.status);
    await audit(req, { action: `appointment.${body.status.toLowerCase()}`, resourceType: 'appointment', resourceId: a.id, patientId: a.patientId });
    return toAppointmentDto(a);
  },
};
