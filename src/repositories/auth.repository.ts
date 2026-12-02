import type { Prisma } from '@prisma/client';
import { prisma } from '../database/prisma.js';
import { sha256 } from '../security/crypto.js';

/** Data access for sign-up, sign-in, passwords and invitations. */
export const authRepository = {
  byEmail: (email: string) => prisma.user.findUnique({ where: { email } }),
  byPhone: (phone: string) => prisma.user.findUnique({ where: { phone } }),
  bySub: (field: 'googleSub' | 'appleSub', sub: string) => prisma.user.findFirst({ where: { [field]: sub } }),
  /** A patient who signed up with Google or Apple: no password; the provider has verified the email. */
  createSocialPatient: (data: { googleSub?: string; appleSub?: string; email: string | null; emailVerifiedAt: Date | null; firstName: string; lastName: string; preferredLanguage: 'en' | 'pcm' | 'yo' | 'ha' | 'ig' }) =>
    prisma.user.create({ data: { ...data, role: 'PATIENT', status: 'ACTIVE', patientProfile: { create: { dataProcessingConsentAt: new Date() } } } }),
  byId: (id: string) => prisma.user.findUnique({ where: { id } }),
  byIdOrThrow: (id: string) => prisma.user.findUniqueOrThrow({ where: { id } }),
  update: (id: string, data: Prisma.UserUpdateInput) => prisma.user.update({ where: { id }, data }),

  createPatient: (data: { email: string; phone?: string; passwordHash: string; firstName: string; lastName: string; preferredLanguage: 'en' | 'pcm' | 'yo' | 'ha' | 'ig' }) =>
    prisma.user.create({ data: { ...data, role: 'PATIENT', patientProfile: { create: { dataProcessingConsentAt: new Date() } } } }),
  /** The hospital and its first administrator, together. */
  createHospitalWithAdmin: (hospital: Prisma.HospitalCreateInput, admin: { email: string; phone?: string; passwordHash: string; firstName: string; lastName: string }) =>
    prisma.$transaction(async (tx) => {
      const h = await tx.hospital.create({ data: hospital });
      return tx.user.create({ data: { ...admin, role: 'HOSPITAL', memberships: { create: { hospitalId: h.id, role: 'ADMIN' } } } });
    }),

  /** Sign out every other session of this user (keeps the one making the request). */
  revokeOtherSessions: (userId: string, keepFamilyId: string) =>
    prisma.refreshToken.updateMany({ where: { userId, revokedAt: null, familyId: { not: keepFamilyId } }, data: { revokedAt: new Date() } }),
  refreshOwner: async (refreshToken: string) => (await prisma.refreshToken.findUniqueOrThrow({ where: { tokenHash: sha256(refreshToken) } })).userId,

  liveInvite: async (token: string) => {
    const invite = await prisma.invite.findUnique({ where: { tokenHash: sha256(token) }, include: { hospital: true } });
    return invite && !invite.acceptedAt && !invite.revokedAt && invite.expiresAt > new Date() ? invite : null;
  },
  markInviteAccepted: (id: string) => prisma.invite.update({ where: { id }, data: { acceptedAt: new Date() } }),
  /** New account from an invitation: the link proves control of the email address. */
  createFromInvite: (invite: { id: string; email: string; firstName: string; lastName: string; hospitalId: string; role: 'ADMIN' | 'DOCTOR'; specialty: string | null }, input: { passwordHash: string; phone?: string; mdcnLicenseNumber?: string; specialty?: string }) =>
    prisma.$transaction(async (tx) => {
      const role = invite.role === 'DOCTOR' ? ('DOCTOR' as const) : ('HOSPITAL' as const);
      const u = await tx.user.create({
        data: {
          email: invite.email,
          phone: input.phone,
          passwordHash: input.passwordHash,
          role,
          status: 'ACTIVE',
          emailVerifiedAt: new Date(),
          firstName: invite.firstName,
          lastName: invite.lastName,
          memberships: { create: { hospitalId: invite.hospitalId, role: invite.role } },
          ...(role === 'DOCTOR' ? { doctorProfile: { create: { mdcnLicenseNumber: input.mdcnLicenseNumber!, specialty: input.specialty ?? invite.specialty } } } : {}),
        },
      });
      await tx.invite.update({ where: { id: invite.id }, data: { acceptedAt: new Date() } });
      return u;
    }),
  activeHospitalAdmins: (hospitalId: string, exceptUserId: string) =>
    prisma.hospitalMembership.findMany({ where: { hospitalId, role: 'ADMIN', active: true, userId: { not: exceptUserId } }, select: { userId: true } }),
};
