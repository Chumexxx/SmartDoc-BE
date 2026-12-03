import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { careController as c } from '../controllers/care.controller.js';
import { answerFollowUp, cancelFollowUp, encounterFollowUps, markDoseTaken, myFollowUps, myMedicines, scheduleFollowUp, setReminders } from '../dtos/care.dto.js';

/** Patients: their medicine reminders and check-ins, under /me. */
export const careMeRouter = Router();
const ME = '/me';
const tags = ['Follow-up care'];
const patients = ['medical-history:manage:self' as const];

defineRoute(careMeRouter, ME, {
  ...myMedicines,
  method: 'get',
  path: '/medicines',
  tags,
  permissions: patients,
  summary: 'Your medicines with reminders: doses due today, the next dose, and how many you have taken',
  handler: c.medicines,
});

defineRoute(careMeRouter, ME, {
  ...markDoseTaken,
  method: 'post',
  path: '/medicines/reminders/:id/taken',
  tags,
  permissions: patients,
  summary: 'Mark a dose as taken',
  handler: c.taken,
});

defineRoute(careMeRouter, ME, {
  ...setReminders,
  method: 'post',
  path: '/prescriptions/:id/reminders',
  tags,
  permissions: patients,
  summary: 'Turn reminders for a prescription on or off',
  handler: c.setReminders,
});

defineRoute(careMeRouter, ME, {
  ...myFollowUps,
  method: 'get',
  path: '/follow-ups',
  tags,
  permissions: patients,
  summary: 'Check-ins from your doctors waiting for your answer',
  handler: c.myFollowUps,
});

defineRoute(careMeRouter, ME, {
  ...answerFollowUp,
  method: 'post',
  path: '/follow-ups/:id/respond',
  tags,
  permissions: patients,
  summary: 'Answer a check-in. "Worse" opens a new consultation with the assistant (triaged as usual) and tells your doctor.',
  handler: c.answer,
});

/** Doctors: schedule check-ins for their patients. */
export const careClinicalRouter = Router();
const CL = '/clinical';
const doctors = ['prescriptions:issue' as const];

defineRoute(careClinicalRouter, CL, {
  ...scheduleFollowUp,
  method: 'post',
  path: '/encounters/:id/follow-ups',
  status: 201,
  tags,
  permissions: doctors,
  summary: 'Schedule a check-in: the patient is asked how they feel after the given number of days',
  handler: c.schedule,
});

defineRoute(careClinicalRouter, CL, {
  ...encounterFollowUps,
  method: 'get',
  path: '/encounters/:id/follow-ups',
  tags,
  permissions: ['encounters:read'],
  summary: 'Check-ins scheduled for a consultation',
  handler: c.forEncounter,
});

defineRoute(careClinicalRouter, CL, {
  ...cancelFollowUp,
  method: 'post',
  path: '/follow-ups/:id/cancel',
  tags,
  permissions: doctors,
  summary: 'Cancel a check-in that has not been sent yet',
  handler: c.cancel,
});
