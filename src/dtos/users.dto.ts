import { z } from 'zod';
import type { HospitalMembership, User, DoctorProfile, Hospital } from '@prisma/client';
import { MFA_RECOMMENDED_ROLES } from '../security/permissions.js';

export const languageEnum = z.enum(['en', 'pcm', 'yo', 'ha', 'ig']);
export const roleEnum = z.enum(['PATIENT', 'DOCTOR', 'HOSPITAL', 'ADMIN', 'SUPER_ADMIN']);

export const membershipDto = z.object({
  hospitalId: z.string(),
  hospitalName: z.string(),
  role: z.enum(['ADMIN', 'DOCTOR']),
  hospitalVerified: z.boolean(),
});

export const meDto = z.object({
  id: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  firstName: z.string(),
  lastName: z.string(),
  role: roleEnum,
  status: z.enum(['PENDING', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED']),
  preferredLanguage: languageEnum,
  emailVerified: z.boolean(),
  mfaEnabled: z.boolean(),
  /** Two-step verification is recommended (not required) for this account type */
  mfaRecommended: z.boolean(),
  memberships: z.array(membershipDto),
  doctor: z
    .object({
      mdcnLicenseNumber: z.string(),
      specialty: z.string().nullable(),
      verificationStatus: z.enum(['PENDING', 'VERIFIED', 'REJECTED']),
      onDuty: z.boolean(),
    })
    .nullable(),
});
export type MeDto = z.input<typeof meDto>;

type UserWithRelations = User & {
  memberships?: (HospitalMembership & { hospital: Pick<Hospital, 'name' | 'verificationStatus'> })[];
  doctorProfile?: DoctorProfile | null;
};

export const meInclude = {
  memberships: { where: { active: true }, include: { hospital: { select: { name: true, verificationStatus: true } } } },
  doctorProfile: true,
} as const;

export function toMeDto(u: UserWithRelations): MeDto {
  return {
    id: u.id,
    email: u.email,
    phone: u.phone,
    firstName: u.firstName,
    lastName: u.lastName,
    role: u.role,
    status: u.status,
    preferredLanguage: u.preferredLanguage,
    emailVerified: !!u.emailVerifiedAt,
    mfaEnabled: !!u.mfaEnabledAt,
    mfaRecommended: MFA_RECOMMENDED_ROLES.has(u.role),
    memberships: (u.memberships ?? []).map((m) => ({
      hospitalId: m.hospitalId,
      hospitalName: m.hospital.name,
      role: m.role,
      hospitalVerified: m.hospital.verificationStatus === 'VERIFIED',
    })),
    doctor: u.doctorProfile
      ? {
          mdcnLicenseNumber: u.doctorProfile.mdcnLicenseNumber,
          specialty: u.doctorProfile.specialty,
          verificationStatus: u.doctorProfile.verificationStatus,
          onDuty: u.doctorProfile.onDuty,
        }
      : null,
  };
}

/** Minimal public view of another person (e.g. the doctor shown to a patient). */
export const personDto = z.object({
  id: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  role: roleEnum,
});
export const toPersonDto = (u: Pick<User, 'id' | 'firstName' | 'lastName' | 'role'>) => ({
  id: u.id,
  firstName: u.firstName,
  lastName: u.lastName,
  role: u.role,
});

// ─── Contracts ─────────────────────────────────────────────────────────────

const ok = z.object({ ok: z.literal(true) });
const pageQuery = z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) });

export const consentDto = z.object({
  id: z.string(),
  hospitalId: z.string(),
  hospitalName: z.string(),
  scope: z.enum(['FULL_RECORD', 'ENCOUNTERS_ONLY']),
  grantedAt: z.string(),
  revokedAt: z.string().nullable(),
});

export const getMe = { response: meDto };
export const updateMe = {
  // .strict() rejects any extra key: this is what stops mass-assignment (e.g. sending `role`).
  body: z
    .object({
      firstName: z.string().trim().min(1).max(100),
      lastName: z.string().trim().min(1).max(100),
      phone: z.string().trim().regex(/^\+[0-9]{10,15}$/, 'Use international format, e.g. +2348012345678').nullable(),
      preferredLanguage: languageEnum,
    })
    .partial()
    .strict(),
  response: meDto,
};
export const listConsents = { response: z.array(consentDto) };
export const grantConsent = { body: z.object({ hospitalId: z.uuid(), scope: z.enum(['FULL_RECORD', 'ENCOUNTERS_ONLY']) }).strict(), response: z.object({ id: z.string() }) };
export const revokeConsent = { params: z.object({ id: z.uuid() }) };
export const accessLog = {
  query: pageQuery,
  response: z.array(z.object({ at: z.string(), action: z.string(), description: z.string(), actorName: z.string().nullable(), actorRole: z.string().nullable() })),
};
export const exportData = {};
export const deleteAccount = {
  body: z
    .object({
      password: z.string().min(1),
      confirm: z.literal('DELETE', { message: 'Type DELETE to confirm' }),
      code: z.string().trim().optional(),
      recoveryCode: z.string().trim().optional(),
      closeHospitals: z.boolean().default(false),
    })
    .strict(),
  response: z.object({ ok: z.literal(true), hospitalsClosed: z.number(), requeued: z.number() }),
};
export const deletionPreviewContract = {
  response: z.object({
    canDelete: z.boolean(),
    blockedReason: z.string().nullable(),
    needsSecondFactor: z.boolean(),
    hospitals: z.array(z.object({ id: z.string(), name: z.string(), role: z.enum(['ADMIN', 'DOCTOR']) })),
    soleAdminOf: z.array(z.object({ id: z.string(), name: z.string(), doctors: z.number() })),
    openConsultations: z.number(),
  }),
};
export { ok as okDto };
