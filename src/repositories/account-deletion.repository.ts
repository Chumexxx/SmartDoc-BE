import { prisma } from '../database/prisma.js';

/** Data access for deleting accounts and closing hospitals. */
export const accountDeletionRepository = {
  adminMembershipsOf: (userId: string) =>
    prisma.hospitalMembership.findMany({ where: { userId, role: 'ADMIN', active: true }, include: { hospital: { select: { id: true, name: true, closedAt: true } } } }),
  countActive: (hospitalId: string, role: 'ADMIN' | 'DOCTOR') => prisma.hospitalMembership.count({ where: { hospitalId, role, active: true } }),
  activeMembershipsOf: (userId: string) => prisma.hospitalMembership.findMany({ where: { userId, active: true }, include: { hospital: { select: { name: true } } } }),
  countActiveMembershipsOf: (userId: string) => prisma.hospitalMembership.count({ where: { userId, active: true } }),
  openConsultationsAsDoctor: (userId: string) => prisma.encounter.count({ where: { doctorId: userId, status: { in: ['WITH_DOCTOR', 'AWAITING_PAYMENT'] } } }),

  /** Erase personal details and two-step state; end consent; take a doctor off duty; forget push devices. */
  erasePersonalData: (userId: string) =>
    prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: {
          status: 'DEACTIVATED',
          email: `deleted+${userId}@smartdoc.invalid`,
          phone: null,
          firstName: 'Deleted',
          lastName: 'User',
          passwordHash: null,
          mfaSecretEnc: null,
          mfaEnabledAt: null,
          mfaPendingSecretEnc: null,
        },
      }),
      prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
      prisma.patientProfile.updateMany({ where: { userId }, data: { addressEnc: null, emergencyContactName: null, emergencyContactPhoneEnc: null, insuranceNumberEnc: null } }),
      prisma.consent.updateMany({ where: { patientId: userId, revokedAt: null }, data: { revokedAt: new Date() } }),
      prisma.doctorProfile.updateMany({ where: { userId }, data: { onDuty: false, onDutySince: null } }),
      prisma.deviceToken.deleteMany({ where: { userId } }),
    ]),

  hospital: (id: string) => prisma.hospital.findUnique({ where: { id } }),
  /** Closed hospitals drop out of search, consent and invitations (they're no longer "verified"). */
  markHospitalClosed: async (id: string, actorId: string, reason: string | null) => {
    const h = await prisma.hospital.findUniqueOrThrow({ where: { id }, select: { registrationNumber: true } });
    // Release the registry facility (and its registration number) so the real facility can register again later.
    return prisma.hospital.update({
      where: { id },
      data: { closedAt: new Date(), closedById: actorId, closedReason: reason, verificationStatus: 'REJECTED', registryEntryId: null, registrationNumber: `${h.registrationNumber}~closed~${id.slice(0, 8)}` },
    });
  },
  activeMembersOf: (hospitalId: string) => prisma.hospitalMembership.findMany({ where: { hospitalId, active: true }, include: { user: { select: { id: true, email: true, firstName: true } } } }),
  /** Waiting cases go to everyone on duty; consent, preferred-hospital choices and pending invitations end. */
  releaseHospital: (hospitalId: string) =>
    prisma.$transaction([
      prisma.handoff.updateMany({ where: { targetHospitalId: hospitalId, status: { in: ['PENDING', 'ESCALATED'] } }, data: { targetHospitalId: null } }),
      prisma.consent.updateMany({ where: { hospitalId, revokedAt: null }, data: { revokedAt: new Date() } }),
      prisma.patientProfile.updateMany({ where: { preferredHospitalId: hospitalId }, data: { preferredHospitalId: null } }),
      prisma.invite.updateMany({ where: { hospitalId, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]),
};
