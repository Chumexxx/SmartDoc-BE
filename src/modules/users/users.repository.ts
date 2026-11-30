import type { Prisma } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { profileInclude } from '../patients/patient.dto.js';
import { meInclude } from './user.dto.js';

/** Data access for the signed-in user's account, consents, access log and data export. */
export const usersRepository = {
  findById: (id: string) => prisma.user.findUniqueOrThrow({ where: { id } }),
  me: (id: string) => prisma.user.findUniqueOrThrow({ where: { id }, include: meInclude }),
  update: (id: string, data: Prisma.UserUpdateInput) => prisma.user.update({ where: { id }, data, include: meInclude }),

  consents: (patientId: string) => prisma.consent.findMany({ where: { patientId }, include: { hospital: { select: { name: true } } }, orderBy: { grantedAt: 'desc' } }),
  verifiedHospital: (id: string) => prisma.hospital.findFirst({ where: { id, verificationStatus: 'VERIFIED' } }),
  /** One active consent per hospital: granting again replaces the previous one. */
  replaceConsent: (patientId: string, hospitalId: string, scope: 'FULL_RECORD' | 'ENCOUNTERS_ONLY') =>
    prisma.$transaction(async (tx) => {
      await tx.consent.updateMany({ where: { patientId, hospitalId, revokedAt: null }, data: { revokedAt: new Date() } });
      return tx.consent.create({ data: { patientId, hospitalId, scope } });
    }),
  revokeConsent: (patientId: string, id: string) => prisma.consent.updateMany({ where: { id, patientId, revokedAt: null }, data: { revokedAt: new Date() } }),

  accessBy: (patientId: string, page: { skip: number; take: number }) =>
    prisma.auditLog.findMany({ where: { patientId, actorId: { not: patientId } }, orderBy: { createdAt: 'desc' }, ...page }),
  names: (ids: string[]) => prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } }),

  exportAccount: (id: string) =>
    prisma.user.findUniqueOrThrow({
      where: { id },
      include: { patientProfile: { include: profileInclude }, consentsGiven: true, appointmentsAsPatient: true, prescriptions: { include: { items: true } } },
    }),
  exportEncounters: (patientId: string) => prisma.encounter.findMany({ where: { patientId }, include: { messages: { orderBy: { createdAt: 'asc' } }, triages: true } }),
};
