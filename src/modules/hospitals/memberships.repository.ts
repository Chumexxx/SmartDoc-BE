import type { MembershipEndedBy, MembershipRole } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';

/** Data access for hospital memberships (who works where, and how access ended) and invitations. */
export const membershipsRepository = {
  find: (userId: string, hospitalId: string) =>
    prisma.hospitalMembership.findUnique({
      where: { userId_hospitalId: { userId, hospitalId } },
      include: { hospital: { select: { name: true } }, user: { select: { email: true, firstName: true } } },
    }),
  countActiveAdmins: (hospitalId: string) => prisma.hospitalMembership.count({ where: { hospitalId, role: 'ADMIN', active: true } }),
  activeAdminIds: async (hospitalId: string) => (await prisma.hospitalMembership.findMany({ where: { hospitalId, role: 'ADMIN', active: true }, select: { userId: true } })).map((a) => a.userId),
  countActiveDoctorMemberships: (userId: string) => prisma.hospitalMembership.count({ where: { userId, role: 'DOCTOR', active: true } }),
  end: (id: string, ended: { by: MembershipEndedBy; byId: string; reason: string | null }) =>
    prisma.hospitalMembership.update({ where: { id }, data: { active: false, endedAt: new Date(), endedBy: ended.by, endedById: ended.byId, endReason: ended.reason } }),
  /** Re-joining reuses the old membership row and clears how it ended. */
  join: (userId: string, hospitalId: string, role: MembershipRole) =>
    prisma.hospitalMembership.upsert({
      where: { userId_hospitalId: { userId, hospitalId } },
      create: { userId, hospitalId, role },
      update: { role, active: true, joinedAt: new Date(), endedAt: null, endedBy: null, endedById: null, endReason: null },
    }),
  takeOffDuty: (userId: string) => prisma.doctorProfile.updateMany({ where: { userId }, data: { onDuty: false, onDutySince: null } }),
  /** A doctor's consultations still in progress at a hospital (and, if they have no hospital left, pool cases too). */
  openConsultations: (doctorId: string, hospitalId: string, includeUnassignedHospital: boolean) =>
    prisma.encounter.findMany({
      where: { doctorId, status: { in: ['WITH_DOCTOR', 'AWAITING_PAYMENT'] }, OR: [{ hospitalId }, ...(includeUnassignedHospital ? [{ hospitalId: null }] : [])] },
    }),

  // Invitations
  hospital: (id: string) => prisma.hospital.findUniqueOrThrow({ where: { id } }),
  userWithMembershipAt: (email: string, hospitalId: string) => prisma.user.findUnique({ where: { email }, include: { memberships: { where: { hospitalId } } } }),
  /** One live invitation per person per hospital: older ones are cancelled. */
  replaceInvite: async (data: { hospitalId: string; sentById: string; email: string; firstName: string; lastName: string; role: MembershipRole; specialty?: string; tokenHash: string; expiresAt: Date }) => {
    await prisma.invite.updateMany({ where: { hospitalId: data.hospitalId, email: data.email, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
    return prisma.invite.create({ data });
  },
};
