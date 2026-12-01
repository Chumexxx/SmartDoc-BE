import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { doctorsController as c } from '../controllers/doctors.controller.js';
import { addSlots, doctorAvailability, listDoctors, myHospitals, removeSlot, resignHospital, setDuty, updateDoctorProfile } from '../dtos/doctors.dto.js';

export const doctorsRouter = Router();
const M = '/doctors';
const tags = ['Doctors'];

defineRoute(doctorsRouter, M, {
  ...setDuty,
  method: 'post',
  path: '/me/duty',
  tags,
  permissions: ['duty:toggle:self'],
  summary: 'Go on or off duty (on-duty doctors receive new cases)',
  handler: c.setDuty,
});

defineRoute(doctorsRouter, M, {
  ...updateDoctorProfile,
  method: 'patch',
  path: '/me',
  tags,
  permissions: ['profile:update:self', 'duty:toggle:self'],
  summary: 'Update your doctor profile',
  handler: c.updateProfile,
});

defineRoute(doctorsRouter, M, {
  ...listDoctors,
  method: 'get',
  path: '',
  tags,
  summary: 'Verified doctors (e.g. to book an appointment)',
  handler: c.list,
});

defineRoute(doctorsRouter, M, {
  ...doctorAvailability,
  method: 'get',
  path: '/:id/availability',
  tags,
  summary: 'Open appointment slots for a doctor in the next 30 days',
  handler: c.availability,
});

defineRoute(doctorsRouter, M, {
  ...addSlots,
  method: 'post',
  path: '/me/availability',
  status: 201,
  tags,
  permissions: ['availability:manage:self'],
  summary: 'Add bookable slots (each 15–120 minutes)',
  handler: c.addSlots,
});

defineRoute(doctorsRouter, M, {
  ...removeSlot,
  method: 'delete',
  path: '/me/availability/:id',
  tags,
  permissions: ['availability:manage:self'],
  summary: 'Remove a slot',
  handler: c.removeSlot,
});

defineRoute(doctorsRouter, M, {
  ...myHospitals,
  method: 'get',
  path: '/me/hospitals',
  tags,
  permissions: ['duty:toggle:self'],
  summary: 'Hospitals you work at, and ones you have left (with when and why)',
  handler: c.myHospitals,
});

defineRoute(doctorsRouter, M, {
  ...resignHospital,
  method: 'post',
  path: '/me/hospitals/:hospitalId/resign',
  tags,
  permissions: ['duty:toggle:self'],
  summary: 'Leave a hospital. Your open consultations there are passed to its other doctors; to return, the hospital invites you again.',
  handler: c.resign,
});
