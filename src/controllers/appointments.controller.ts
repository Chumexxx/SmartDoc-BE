import type { CtxOf } from '../models/handler-context.model.js';
import { appointmentsService as svc } from '../services/appointments.service.js';
import type { bookAppointment, changeAppointment, listAppointments } from '../dtos/appointments.dto.js';

export const appointmentsController = {
  book: ({ auth, meta, body }: CtxOf<typeof bookAppointment>) => svc.book(meta, auth.userId, body),
  list: ({ auth, query }: CtxOf<typeof listAppointments>) => svc.listMine(auth.userId, query.upcoming),
  change: ({ auth, meta, params, body }: CtxOf<typeof changeAppointment>) => svc.change(meta, auth.userId, params.id, body.status),
};
