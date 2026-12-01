import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { usersController as c } from '../controllers/users.controller.js';
import { accessLog, deleteAccount, deletionPreviewContract, exportData, getMe, grantConsent, listConsents, revokeConsent, updateMe } from '../dtos/users.dto.js';

/** The signed-in user's own account. (Medical profile: patients module. Notifications/devices: notifications module.) */
export const usersRouter = Router();
const M = '/me';
const tags = ['Me'];

defineRoute(usersRouter, M, {
  ...getMe,
  method: 'get',
  path: '',
  tags,
  allowWithoutMfa: true,
  permissions: ['profile:read:self'],
  summary: 'The signed-in user',
  handler: c.me,
});

defineRoute(usersRouter, M, {
  ...updateMe,
  method: 'patch',
  path: '',
  tags,
  permissions: ['profile:update:self'],
  summary: 'Update your name, phone or language. Role, status and email cannot be changed here.',
  handler: c.update,
});

defineRoute(usersRouter, M, {
  ...listConsents,
  method: 'get',
  path: '/consents',
  tags,
  permissions: ['consent:manage:self'],
  summary: 'Hospitals you have allowed to see your records',
  handler: c.consents,
});

defineRoute(usersRouter, M, {
  ...grantConsent,
  method: 'post',
  path: '/consents',
  status: 201,
  tags,
  permissions: ['consent:manage:self'],
  summary: 'Allow a hospital to see your records',
  handler: c.grantConsent,
});

defineRoute(usersRouter, M, {
  ...revokeConsent,
  method: 'delete',
  path: '/consents/:id',
  tags,
  permissions: ['consent:manage:self'],
  summary: 'Withdraw a hospital’s access to your records',
  handler: c.revokeConsent,
});

defineRoute(usersRouter, M, {
  ...accessLog,
  method: 'get',
  path: '/access-log',
  tags,
  permissions: ['consent:manage:self'],
  summary: 'Who has accessed your health records (patients)',
  handler: c.accessLog,
});

defineRoute(usersRouter, M, {
  ...exportData,
  method: 'get',
  path: '/export',
  tags,
  permissions: ['data:export:self'],
  summary: 'Download a copy of all your data (JSON)',
  handler: c.exportData,
});

defineRoute(usersRouter, M, {
  ...deleteAccount,
  method: 'post',
  path: '/delete-account',
  tags,
  permissions: ['data:delete:self'],
  allowWithoutMfa: true,
  summary: 'Delete your account. Needs your password, a second factor if two-step verification is on, and confirm: "DELETE". A hospital’s only administrator must also pass closeHospitals: true (the hospital’s account closes and its doctors lose access).',
  handler: c.deleteAccount,
});

defineRoute(usersRouter, M, {
  ...deletionPreviewContract,
  method: 'get',
  path: '/delete-account',
  tags,
  permissions: ['data:delete:self'],
  allowWithoutMfa: true,
  summary: 'What deleting your account would do (for the confirmation dialog)',
  handler: c.deletionPreview,
});
