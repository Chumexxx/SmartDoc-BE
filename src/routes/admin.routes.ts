import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { adminController as c } from '../controllers/admin.controller.js';
import {
  addUserNote,
  closeHospitalByAdmin,
  deleteUser,
  demoteUser,
  listHospitals,
  pendingDoctors,
  promoteUser,
  resetUserMfa,
  searchUsers,
  setUserStatus,
  signOutUser,
  statsContract,
  userDetail,
  userOverview,
  verifyDoctorLicence,
  verifyHospital,
} from '../dtos/admin.dto.js';

/**
 * Platform administration. Every route requires the ADMIN or SUPER_ADMIN role, two-step verification where
 * MFA_REQUIRED_ROLES says so, and (if configured) a request from ADMIN_IP_ALLOWLIST. Admins manage accounts and
 * verification; they cannot read clinical content. (Audit trail: audit module. Analytics: analytics module.)
 */
export const adminRouter = Router();
const M = '/admin';
const base = { tags: ['Admin'], admin: true as const };

defineRoute(adminRouter, M, {
  ...base,
  ...statsContract,
  method: 'get',
  path: '/stats',
  permissions: ['admin:stats:read'],
  summary: 'Platform counts',
  handler: c.stats,
});

// Accounts.
defineRoute(adminRouter, M, {
  ...base,
  ...searchUsers,
  method: 'get',
  path: '/users',
  permissions: ['admin:users:read'],
  summary: 'Search accounts',
  handler: c.searchUsers,
});

defineRoute(adminRouter, M, {
  ...base,
  ...userDetail,
  method: 'get',
  path: '/users/:id',
  permissions: ['admin:users:read'],
  summary: 'One account in detail: memberships, activity counts, live sessions, recent actions and internal notes (no clinical content)',
  handler: c.userDetail,
});

defineRoute(adminRouter, M, {
  ...base,
  ...userOverview,
  method: 'get',
  path: '/users/:id/overview',
  permissions: ['admin:users:read'],
  summary: 'User 360: sign-in methods, consultations and payments (counts), consents, check-ins, support, and the audit trail by and about the person. No clinical content.',
  handler: c.userOverview,
});

defineRoute(adminRouter, M, {
  ...base,
  ...setUserStatus,
  method: 'post',
  path: '/users/:id/status',
  permissions: ['admin:users:manage'],
  summary: 'Suspend or reactivate an account (suspending signs it out everywhere)',
  handler: c.setStatus,
});

defineRoute(adminRouter, M, {
  ...base,
  ...resetUserMfa,
  method: 'post',
  path: '/users/:id/reset-mfa',
  permissions: ['admin:users:manage'],
  summary: 'Clear a user’s authenticator and recovery codes so they can set it up again (e.g. lost phone)',
  handler: c.resetMfa,
});

defineRoute(adminRouter, M, {
  ...base,
  ...deleteUser,
  method: 'post',
  path: '/users/:id/delete',
  permissions: ['admin:users:manage'],
  summary: 'Delete an account: personal details are erased and the user is signed out (admins cannot delete admins or the super admin). A hospital’s only administrator can only be deleted together with the hospital (closeHospitals).',
  handler: c.deleteUser,
});

defineRoute(adminRouter, M, {
  ...base,
  ...promoteUser,
  method: 'post',
  path: '/users/:id/promote',
  permissions: ['admin:admins:manage'],
  summary: 'Make an existing user a platform administrator (super admin only)',
  handler: c.promote,
});

defineRoute(adminRouter, M, {
  ...base,
  ...demoteUser,
  method: 'post',
  path: '/users/:id/demote',
  permissions: ['admin:admins:manage'],
  summary: 'Remove a platform administrator, restoring their previous role (super admin only)',
  handler: c.demote,
});

defineRoute(adminRouter, M, {
  ...base,
  ...addUserNote,
  method: 'post',
  path: '/users/:id/notes',
  status: 201,
  permissions: ['admin:users:manage'],
  summary: 'Add an internal note to an account (visible to administrators only; notes cannot be edited or deleted)',
  handler: c.addNote,
});

defineRoute(adminRouter, M, {
  ...base,
  ...signOutUser,
  method: 'post',
  path: '/users/:id/sign-out',
  permissions: ['admin:users:manage'],
  summary: 'Sign an account out of every device (e.g. a lost phone or suspected compromise)',
  handler: c.signOut,
});

// Verification.
defineRoute(adminRouter, M, {
  ...base,
  ...listHospitals,
  method: 'get',
  path: '/hospitals',
  permissions: ['admin:hospitals:verify'],
  summary: 'Hospitals by verification status',
  handler: c.hospitals,
});

defineRoute(adminRouter, M, {
  ...base,
  ...verifyHospital,
  method: 'post',
  path: '/hospitals/:id/verification',
  permissions: ['admin:hospitals:verify'],
  summary: 'Approve or reject a hospital after checking its registration',
  handler: c.verifyHospital,
});

defineRoute(adminRouter, M, {
  ...base,
  ...closeHospitalByAdmin,
  method: 'post',
  path: '/hospitals/:id/close',
  permissions: ['admin:hospitals:verify'],
  summary: 'Close a hospital’s SmartDoc account (e.g. fraud or a closure request). Every doctor and administrator loses access through it.',
  handler: c.closeHospital,
});

defineRoute(adminRouter, M, {
  ...base,
  ...pendingDoctors,
  method: 'get',
  path: '/doctors/pending',
  permissions: ['admin:doctors:verify'],
  summary: 'Doctors awaiting licence verification',
  handler: c.pendingDoctors,
});

defineRoute(adminRouter, M, {
  ...base,
  ...verifyDoctorLicence,
  method: 'post',
  path: '/doctors/:id/verification',
  permissions: ['admin:doctors:verify'],
  summary: 'Record the outcome of checking a doctor’s MDCN licence',
  handler: c.verifyDoctor,
});
