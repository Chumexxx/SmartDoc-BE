import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { patientsController as c } from '../controllers/patients.controller.js';
import { addHistory, getProfile, historyBodies, removeHistory, updateProfile, type HistoryKind } from '../dtos/patients.dto.js';

/** The signed-in patient's medical profile, served under /me. */
export const patientsRouter = Router();
const M = '/me';
const tags = ['Me'];
const permissions = ['medical-history:manage:self' as const];

defineRoute(patientsRouter, M, {
  ...getProfile,
  method: 'get',
  path: '/patient-profile',
  tags,
  permissions,
  summary: 'Your medical profile (patients)',
  handler: c.getProfile,
});

defineRoute(patientsRouter, M, {
  ...updateProfile,
  method: 'patch',
  path: '/patient-profile',
  tags,
  permissions,
  summary: 'Update your medical profile (patients)',
  handler: c.updateProfile,
});

for (const kind of Object.keys(historyBodies) as HistoryKind[]) {
  defineRoute(patientsRouter, M, {
    ...addHistory(kind),
    method: 'post',
    path: `/patient-profile/${kind}`,
    status: 201,
    tags,
    permissions,
    summary: `Add to your ${kind}`,
    handler: c.addHistory(kind),
  });
  defineRoute(patientsRouter, M, {
    ...removeHistory,
    method: 'delete',
    path: `/patient-profile/${kind}/:id`,
    tags,
    permissions,
    summary: `Remove from your ${kind}`,
    handler: c.removeHistory(kind),
  });
}
