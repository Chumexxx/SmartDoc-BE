import { z } from 'zod';
import type { HospitalMembership, User, DoctorProfile, Hospital } from '@prisma/client';
import { MFA_RECOMMENDED_ROLES } from '../../auth/permissions.js';

export const languageEnum = z.enum(['en', 'pcm', 'yo', 'ha', 'ig']);
export const roleEnum = z.enum(['PATIENT', 'DOCTOR', 'HOSPITAL', 'ADMIN', 'SUPER_ADMIN']);

export const membershipDto = z.object({
  hospitalId: z.string(),
  hospitalName: z.string(),
  role: z.enum(['ADMIN', 'STAFF', 'DOCTOR']),
  hospitalVerified: z.boolean(),
});

export const meDto = z.object({
  id: z.string(),
  email: z.string(),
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
