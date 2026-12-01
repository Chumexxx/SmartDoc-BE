import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { appointmentsController as c } from '../controllers/appointments.controller.js';
import { bookAppointment, changeAppointment, listAppointments } from '../dtos/appointments.dto.js';

/** Route table only: path, contract, who may call it, and which controller method handles it. */
export const appointmentsRouter = Router();
const M = '/appointments';
const tags = ['Appointments'];

defineRoute(appointmentsRouter, M, {
  ...bookAppointment,
  method: 'post',
  path: '',
  status: 201,
  tags,
  permissions: ['appointments:book'],
  summary: 'Book an appointment in one of a doctor’s open slots',
  handler: c.book,
});

defineRoute(appointmentsRouter, M, {
  ...listAppointments,
  method: 'get',
  path: '',
  tags,
  summary: 'Your appointments (as patient or doctor)',
  handler: c.list,
});

defineRoute(appointmentsRouter, M, {
  ...changeAppointment,
  method: 'patch',
  path: '/:id',
  tags,
  summary: 'Cancel (patient or doctor) or mark completed / no-show (doctor)',
  handler: c.change,
});
