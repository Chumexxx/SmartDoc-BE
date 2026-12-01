import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { clinicalController as c } from '../controllers/clinical.controller.js';
import {
  acceptContract,
  requestRecording,
  respondToRecording,
  stopRecording,
  approveSummary,
  encounterPrescriptions,
  endCall,
  getSummary,
  issuePrescription,
  joinCall,
  myPatients,
  myPrescriptions,
  overrideTriage,
  patientRecord,
  prescriptionPdf,
  queueContract,
  revokePrescription,
  startCall,
} from '../dtos/clinical.dto.js';

export const clinicalRouter = Router();
const M = '/clinical';
const tags = ['Clinical'];

// Queue and the case sheet.
defineRoute(clinicalRouter, M, {
  ...queueContract,
  method: 'get',
  path: '/queue',
  tags,
  permissions: ['queue:read'],
  summary: 'Cases waiting for a doctor that you can take, most urgent first',
  handler: c.queue,
});

defineRoute(clinicalRouter, M, {
  ...acceptContract,
  method: 'post',
  path: '/encounters/:id/accept',
  tags,
  permissions: ['encounters:accept'],
  summary: 'Take a waiting case',
  handler: c.accept,
});

defineRoute(clinicalRouter, M, {
  ...getSummary,
  method: 'get',
  path: '/encounters/:id/summary',
  tags,
  permissions: ['patients:read'],
  summary: 'AI handover note and triage history for a case',
  handler: c.summary,
});

defineRoute(clinicalRouter, M, {
  ...approveSummary,
  method: 'put',
  path: '/encounters/:id/summary',
  tags,
  permissions: ['summaries:approve'],
  summary: 'Edit and approve the handover note (assigned doctor)',
  handler: c.approveSummary,
});

defineRoute(clinicalRouter, M, {
  ...overrideTriage,
  method: 'post',
  path: '/encounters/:id/triage',
  tags,
  permissions: ['triage:override'],
  summary: 'Override the triage level (assigned doctor)',
  handler: c.overrideTriage,
});

// Prescriptions.
defineRoute(clinicalRouter, M, {
  ...issuePrescription,
  method: 'post',
  path: '/encounters/:id/prescriptions',
  status: 201,
  tags,
  permissions: ['prescriptions:issue'],
  summary: 'Issue a prescription (assigned doctor, consultation in progress)',
  handler: c.issuePrescription,
});

defineRoute(clinicalRouter, M, {
  ...encounterPrescriptions,
  method: 'get',
  path: '/encounters/:id/prescriptions',
  tags,
  permissions: ['prescriptions:read'],
  summary: 'Prescriptions issued in a consultation',
  handler: c.encounterPrescriptions,
});

defineRoute(clinicalRouter, M, {
  ...myPrescriptions,
  method: 'get',
  path: '/prescriptions',
  tags,
  permissions: ['prescriptions:read'],
  summary: 'All your prescriptions (patients: issued to you; doctors: issued by you)',
  handler: c.myPrescriptions,
});

defineRoute(clinicalRouter, M, {
  ...prescriptionPdf,
  method: 'get',
  path: '/prescriptions/:id/pdf',
  tags,
  permissions: ['prescriptions:read'],
  summary: 'Download a prescription as PDF',
  handler: c.prescriptionPdf,
});

defineRoute(clinicalRouter, M, {
  ...revokePrescription,
  method: 'post',
  path: '/prescriptions/:id/revoke',
  tags,
  permissions: ['prescriptions:issue'],
  summary: 'Revoke a prescription you issued',
  handler: c.revokePrescription,
});

// Calls (LiveKit).
defineRoute(clinicalRouter, M, {
  ...startCall,
  method: 'post',
  path: '/encounters/:id/calls',
  status: 201,
  tags: ['Calls'],
  permissions: ['calls:start'],
  summary: 'Start a voice or video call in an active consultation; rings the other participant',
  handler: c.startCall,
});

defineRoute(clinicalRouter, M, {
  ...joinCall,
  method: 'post',
  path: '/calls/:id/join',
  tags: ['Calls'],
  permissions: ['calls:join'],
  summary: 'Answer / rejoin a call',
  handler: c.joinCall,
});

defineRoute(clinicalRouter, M, {
  ...endCall,
  method: 'post',
  path: '/calls/:id/end',
  tags: ['Calls'],
  permissions: ['calls:join'],
  summary: 'End or decline a call',
  handler: c.endCall,
});

// Recording a call: only when both people agree. Either can stop it at any time.
defineRoute(clinicalRouter, M, {
  ...requestRecording,
  method: 'post',
  path: '/calls/:id/recording',
  tags: ['Calls'],
  permissions: ['calls:join'],
  summary: 'Ask to record the call (counts as your consent). Recording starts only when the other person agrees. 503 RECORDING_UNAVAILABLE when not set up.',
  handler: c.requestRecording,
});

defineRoute(clinicalRouter, M, {
  ...respondToRecording,
  method: 'post',
  path: '/calls/:id/recording/respond',
  tags: ['Calls'],
  permissions: ['calls:join'],
  summary: 'Agree to (starts recording) or decline the other person’s request to record',
  handler: c.respondToRecording,
});

defineRoute(clinicalRouter, M, {
  ...stopRecording,
  method: 'post',
  path: '/calls/:id/recording/stop',
  tags: ['Calls'],
  permissions: ['calls:join'],
  summary: 'Stop recording. The recording is saved, encrypted, in the consultation.',
  handler: c.stopRecording,
});

/** Mounted in app.ts with a raw body parser (LiveKit signs the exact bytes). */
export const livekitWebhook = c.livekitWebhook;

// Patient records (always with a recorded, lawful basis).
defineRoute(clinicalRouter, M, {
  ...myPatients,
  method: 'get',
  path: '/patients',
  tags,
  permissions: ['patients:read'],
  summary: 'My patients: everyone you may currently open, and why',
  handler: c.myPatients,
});

defineRoute(clinicalRouter, M, {
  ...patientRecord,
  method: 'get',
  path: '/patients/:id',
  tags,
  permissions: ['patients:read'],
  summary: "Pull a patient's full record: profile, history, consultations with handover notes and triage, prescriptions and appointments",
  handler: c.patientRecord,
});
