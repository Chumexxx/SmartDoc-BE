import type { Role } from '@prisma/client';
import { env } from '../../config/env.js';

/**
 * Coarse-grained capabilities per role. These answer "may this kind of user ever do X?".
 * Record-level questions ("may this doctor see THIS patient?") are answered in policies.ts.
 */
export const PERMISSIONS = [
  // self-service
  'profile:read:self',
  'profile:update:self',
  'medical-history:manage:self',
  'consent:manage:self',
  'data:export:self',
  'data:delete:self',
  'notifications:read:self',
  'devices:manage:self',

  // encounters
  'encounters:create', // patient starts an AI consultation
  'encounters:read', // filtered by policy
  'encounters:message', // send in an encounter you participate in
  'encounters:request-doctor',
  'encounters:close',

  // clinical (doctor)
  'queue:read', // see handoffs waiting for a doctor
  'encounters:accept',
  'summaries:approve',
  'triage:override',
  'prescriptions:issue',
  'prescriptions:read',
  'patients:read', // view a patient's record, policy-checked
  'availability:manage:self',
  'duty:toggle:self',

  // calls
  'calls:start',
  'calls:join',

  // appointments & payments
  'appointments:book',
  'appointments:manage',
  'payments:create',

  // hospital
  'hospital:read',
  'hospital:update',
  'hospital:members:manage',
  'hospital:doctors:verify',
  'hospital:dashboard',
  'hospital:patients:read',
  'hospital:audit:read',

  // platform admin
  'admin:users:read',
  'admin:users:manage',
  'admin:hospitals:verify',
  'admin:doctors:verify',
  'admin:audit:read',
  'admin:stats:read',
  'admin:support:manage', // work the support queue, canned replies, help centre
  'admin:admins:manage', // promote / demote platform admins — super admin only
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const SELF: Permission[] = [
  'profile:read:self',
  'profile:update:self',
  'notifications:read:self',
  'devices:manage:self',
  'data:export:self',
  'data:delete:self', // everyone can delete their own account (the super admin is refused in the handler)
];

export const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  PATIENT: new Set<Permission>([
    ...SELF,
    'medical-history:manage:self',
    'consent:manage:self',
    'encounters:create',
    'encounters:read',
    'encounters:message',
    'encounters:request-doctor',
    'encounters:close',
    'prescriptions:read',
    'calls:join',
    'calls:start',
    'appointments:book',
    'payments:create',
  ]),
  DOCTOR: new Set<Permission>([
    ...SELF,
    'encounters:read',
    'encounters:message',
    'encounters:close',
    'queue:read',
    'encounters:accept',
    'summaries:approve',
    'triage:override',
    'prescriptions:issue',
    'prescriptions:read',
    'patients:read',
    'availability:manage:self',
    'duty:toggle:self',
    'calls:start',
    'calls:join',
    'appointments:manage',
  ]),
  // Whoever runs a hospital's account (membership ADMIN at that hospital; a hospital can have co-administrators).
  // Hospitals have no separate staff role: their clinicians are doctors. Each hospital route checks the membership
  // (assertHospitalRole), so a HOSPITAL user can only act on hospitals they administer.
  HOSPITAL: new Set<Permission>([
    ...SELF,
    'encounters:read',
    'patients:read',
    'hospital:read',
    'hospital:update',
    'hospital:members:manage',
    'hospital:doctors:verify',
    'hospital:dashboard',
    'hospital:patients:read',
    'hospital:audit:read',
    'appointments:manage',
  ]),
  // Admins run the platform; they do NOT get clinical read access to patient records by default.
  ADMIN: new Set<Permission>([
    ...SELF,
    'admin:users:read',
    'admin:users:manage',
    'admin:hospitals:verify',
    'admin:doctors:verify',
    'admin:audit:read',
    'admin:stats:read',
    'admin:support:manage',
  ]),
  SUPER_ADMIN: new Set<Permission>([
    ...SELF,
    'admin:users:read',
    'admin:users:manage',
    'admin:hospitals:verify',
    'admin:doctors:verify',
    'admin:audit:read',
    'admin:stats:read',
    'admin:support:manage',
    'admin:admins:manage',
  ]),
};

export const hasPermission = (role: Role, p: Permission) => ROLE_PERMISSIONS[role].has(p);

/**
 * Two-step verification is the user's choice unless MFA_REQUIRED_ROLES lists their role (read on every check, so it can
 * be tightened without a code change). It is recommended for everyone who handles other people's health data or runs the
 * platform, and the apps nudge those roles to turn it on.
 */
export const MFA_REQUIRED_ROLES = { has: (role: Role) => (env.MFA_REQUIRED_ROLES as Role[]).includes(role) };
export const MFA_RECOMMENDED_ROLES: ReadonlySet<Role> = new Set<Role>(['DOCTOR', 'HOSPITAL', 'ADMIN', 'SUPER_ADMIN']);

export const ADMIN_ROLES: ReadonlySet<Role> = new Set<Role>(['ADMIN', 'SUPER_ADMIN']);
