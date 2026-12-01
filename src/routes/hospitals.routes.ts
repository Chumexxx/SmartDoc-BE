import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { memoryUpload } from '../integrations/storage.js';
import { hospitalsController as c } from '../controllers/hospitals.controller.js';
import {
  cancelInvite,
  closeHospitalContract,
  createInviteContract,
  dashboardContract,
  getHospital,
  hospitalAudit,
  hospitalEncounters,
  hospitalPatients,
  importInvites,
  listInvites,
  listMembers,
  revokeMember,
  searchHospitals,
  updateHospital,
  uploadDocument,
  verifyDoctor,
} from '../dtos/hospitals.dto.js';

export const hospitalsRouter = Router();
const M = '/hospitals';
const tags = ['Hospitals'];

defineRoute(hospitalsRouter, M, {
  ...searchHospitals,
  method: 'get',
  path: '',
  tags,
  summary: 'Search verified hospitals (e.g. to choose one or grant consent)',
  handler: c.search,
});

defineRoute(hospitalsRouter, M, {
  ...getHospital,
  method: 'get',
  path: '/:hospitalId',
  tags,
  permissions: ['hospital:read'],
  summary: 'Hospital details (its administrators)',
  handler: c.get,
});

defineRoute(hospitalsRouter, M, {
  ...updateHospital,
  method: 'patch',
  path: '/:hospitalId',
  tags,
  permissions: ['hospital:update'],
  summary: 'Update hospital details (hospital administrators)',
  handler: c.update,
});

defineRoute(hospitalsRouter, M, {
  ...uploadDocument,
  method: 'post',
  path: '/:hospitalId/documents',
  status: 201,
  tags,
  permissions: ['hospital:update'],
  multipart: true,
  middleware: [memoryUpload(10).single('file')],
  summary: 'Upload an accreditation / registration document (PDF or image) for verification',
  handler: c.uploadDocument,
});

// Members: administrators and doctors (no separate staff role).
defineRoute(hospitalsRouter, M, {
  ...listMembers,
  method: 'get',
  path: '/:hospitalId/members',
  tags,
  permissions: ['hospital:read'],
  summary: 'The hospital’s doctors and administrators, including people who have left (with when and why)',
  handler: c.members,
});

defineRoute(hospitalsRouter, M, {
  ...revokeMember,
  method: 'post',
  path: '/:hospitalId/members/:userId/revoke',
  tags,
  permissions: ['hospital:members:manage'],
  summary: 'End a doctor’s (or co-administrator’s) access to this hospital. Their open consultations go back to your queue. To take them back, invite them again.',
  handler: c.revoke,
});

defineRoute(hospitalsRouter, M, {
  ...verifyDoctor,
  method: 'post',
  path: '/:hospitalId/doctors/:userId/verification',
  tags,
  permissions: ['hospital:doctors:verify'],
  summary: 'Record the outcome of checking a doctor’s MDCN licence',
  handler: c.verifyDoctor,
});

// Invitations: hospitals are how doctors get onto SmartDoc.
defineRoute(hospitalsRouter, M, {
  ...listInvites,
  method: 'get',
  path: '/:hospitalId/invites',
  tags,
  permissions: ['hospital:members:manage'],
  summary: 'Invitations sent by the hospital',
  handler: c.invites,
});

defineRoute(hospitalsRouter, M, {
  ...createInviteContract,
  method: 'post',
  path: '/:hospitalId/invites',
  status: 201,
  tags,
  permissions: ['hospital:members:manage'],
  summary: 'Invite a doctor or another administrator by email (existing SmartDoc doctors join with their account)',
  handler: c.invite,
});

defineRoute(hospitalsRouter, M, {
  ...importInvites,
  method: 'post',
  path: '/:hospitalId/invites/import',
  tags,
  permissions: ['hospital:members:manage'],
  multipart: true,
  middleware: [memoryUpload(2).single('file')],
  summary: 'Invite many people from a CSV or Excel roster (columns: first name, last name, email, specialty, role)',
  handler: c.importInvites,
});

defineRoute(hospitalsRouter, M, {
  ...cancelInvite,
  method: 'delete',
  path: '/:hospitalId/invites/:inviteId',
  tags,
  permissions: ['hospital:members:manage'],
  summary: 'Cancel an invitation',
  handler: c.cancelInvite,
});

// Monitoring.
defineRoute(hospitalsRouter, M, {
  ...dashboardContract,
  method: 'get',
  path: '/:hospitalId/dashboard',
  tags,
  permissions: ['hospital:dashboard'],
  summary: 'Live overview: active cases by triage level, SLA breaches, doctors on duty',
  handler: c.dashboard,
});

defineRoute(hospitalsRouter, M, {
  ...hospitalEncounters,
  method: 'get',
  path: '/:hospitalId/encounters',
  tags,
  permissions: ['hospital:dashboard'],
  summary: 'Consultations routed to this hospital (only for patients who consented)',
  handler: c.encounters,
});

defineRoute(hospitalsRouter, M, {
  ...hospitalPatients,
  method: 'get',
  path: '/:hospitalId/patients',
  tags,
  permissions: ['hospital:patients:read'],
  summary: 'Patients who have granted this hospital access',
  handler: c.patients,
});

defineRoute(hospitalsRouter, M, {
  ...hospitalAudit,
  method: 'get',
  path: '/:hospitalId/audit',
  tags,
  permissions: ['hospital:audit:read'],
  summary: 'Access log for actions taken by this hospital’s members',
  handler: c.audit,
});

defineRoute(hospitalsRouter, M, {
  ...closeHospitalContract,
  method: 'post',
  path: '/:hospitalId/close',
  tags,
  permissions: ['hospital:update'],
  summary: 'Close the hospital’s SmartDoc account. All its doctors and administrators lose access through it; open cases go to other doctors; patients’ consent ends. Confirm by typing the hospital’s name, with your password (and a code if you use two-step verification).',
  handler: c.close,
});
