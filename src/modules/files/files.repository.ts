import { prisma } from '../../core/database/prisma.js';

/** Data access for stored files (attachments) and what they belong to. */
export const filesRepository = {
  findWithOwners: (id: string) =>
    prisma.attachment.findUnique({ where: { id }, include: { encounter: true, supportMessage: { select: { ticket: { select: { userId: true } } } } } }),
  findWithPatient: (id: string) => prisma.attachment.findUnique({ where: { id }, include: { encounter: { select: { patientId: true } } } }),
  roleOf: (userId: string) => prisma.user.findUnique({ where: { id: userId }, select: { role: true } }),
};
