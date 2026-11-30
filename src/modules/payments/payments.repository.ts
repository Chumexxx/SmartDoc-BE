import { prisma } from '../../core/database/prisma.js';

/** Data access for consultation payments. */
export const paymentsRepository = {
  findEncounterForPayment: (id: string) => prisma.encounter.findUnique({ where: { id }, include: { hospital: true, patient: true } }),
  findPendingFor: (encounterId: string, amountKobo: number) =>
    prisma.payment.findFirst({ where: { encounterId, status: 'PENDING', amountKobo }, orderBy: { createdAt: 'desc' } }),
  create: (data: { userId: string; encounterId: string; amountKobo: number; reference: string }) => prisma.payment.create({ data }),
  findByReference: (reference: string) => prisma.payment.findUnique({ where: { reference } }),
  markPaid: (id: string) => prisma.payment.update({ where: { id }, data: { status: 'SUCCESS', paidAt: new Date() } }),
  markFailed: (id: string) => prisma.payment.update({ where: { id }, data: { status: 'FAILED' } }),
  findEncounter: (id: string) => prisma.encounter.findUnique({ where: { id } }),
  openConsultation: (encounterId: string) => prisma.encounter.update({ where: { id: encounterId }, data: { status: 'WITH_DOCTOR' } }),
};
