import type { Prisma } from '@prisma/client';
import { prisma } from '../database/prisma.js';

/** The data the access rules need: sessions' users, hospital memberships, consent, care relationships, waiting cases. */
export const accessRepository = {
  /** Re-checked on every request so suspending someone takes effect immediately. */
  sessionUser: (id: string) => prisma.user.findUnique({ where: { id }, select: { status: true, role: true } }),

  membershipHospitalIds: async (userId: string, roles?: ('ADMIN' | 'DOCTOR')[]) =>
    (await prisma.hospitalMembership.findMany({ where: { userId, active: true, ...(roles ? { role: { in: roles } } : {}) }, select: { hospitalId: true } })).map((r) => r.hospitalId),
  doctorMemberships: (doctorId: string) => prisma.hospitalMembership.findMany({ where: { userId: doctorId, role: 'DOCTOR' }, select: { hospitalId: true, active: true } }),
  doctorVerification: async (userId: string) => (await prisma.doctorProfile.findUnique({ where: { userId }, select: { verificationStatus: true } }))?.verificationStatus ?? null,

  hasConsent: async (patientId: string, hospitalIds: string[], fullRecord: boolean) =>
    !!(await prisma.consent.findFirst({ where: { patientId, hospitalId: { in: hospitalIds }, revokedAt: null, ...(fullRecord ? { scope: 'FULL_RECORD' as const } : {}) }, select: { id: true } })),

  encounterStates: (where: Prisma.EncounterWhereInput) => prisma.encounter.findMany({ where, select: { status: true, closedAt: true } }),
  waitingHandoffExists: async (where: Prisma.HandoffWhereInput) => !!(await prisma.handoff.findFirst({ where: { status: { in: ['PENDING', 'ESCALATED'] }, ...where }, select: { id: true } })),
  encounter: (id: string) => prisma.encounter.findUnique({ where: { id } }),
};
