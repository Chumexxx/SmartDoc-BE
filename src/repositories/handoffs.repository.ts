import type { Prisma, TriageLevel } from '@prisma/client';
import { prisma } from '../database/prisma.js';

const WAITING = ['PENDING', 'ESCALATED'] as const;

/** Data access for doctor handoffs (the queue), routing and accepting cases. */
export const handoffsRepository = {
  /** Verified, on-duty, active doctors; limited to one hospital's doctors when given. */
  eligibleDoctorIds: async (hospitalId: string | null) =>
    (
      await prisma.doctorProfile.findMany({
        where: { verificationStatus: 'VERIFIED', onDuty: true, user: { status: 'ACTIVE', ...(hospitalId ? { memberships: { some: { hospitalId, role: 'DOCTOR', active: true } } } : {}) } },
        select: { userId: true },
      })
    ).map((d) => d.userId),

  waitingFor: (encounterId: string) => prisma.handoff.findFirst({ where: { encounterId, status: { in: [...WAITING] } } }),
  create: (data: Prisma.HandoffUncheckedCreateInput) => prisma.handoff.create({ data }),
  update: (id: string, data: Prisma.HandoffUncheckedUpdateInput) => prisma.handoff.update({ where: { id }, data }),
  /** Overdue handoffs, most severe and longest overdue first, skipping ones already handled in this sweep. */
  overdue: (now: Date, handled: string[], take: number) =>
    prisma.handoff.findMany({
      where: { status: { in: [...WAITING] }, slaDeadline: { lt: now }, ...(handled.length ? { id: { notIn: handled } } : {}) },
      include: { encounter: true },
      orderBy: [{ triageLevel: 'asc' }, { slaDeadline: 'asc' }],
      take,
    }),
  /** Accept atomically: only one doctor can win a waiting case. */
  claim: async (id: string, doctorId: string) =>
    (await prisma.handoff.updateMany({ where: { id, status: { in: [...WAITING] } }, data: { status: 'ACCEPTED', acceptedById: doctorId, acceptedAt: new Date() } })).count === 1,

  preferredHospital: async (patientId: string) => (await prisma.patientProfile.findUnique({ where: { userId: patientId }, select: { preferredHospitalId: true } }))?.preferredHospitalId ?? null,
  hasConsent: async (patientId: string, hospitalId: string) => !!(await prisma.consent.findFirst({ where: { patientId, hospitalId, revokedAt: null }, select: { id: true } })),
  hospitalAdminIds: async (hospitalId: string) => (await prisma.hospitalMembership.findMany({ where: { hospitalId, role: 'ADMIN', active: true }, select: { userId: true } })).map((a) => a.userId),
  hospital: (id: string) => prisma.hospital.findUnique({ where: { id } }),
  doctorWithUser: (userId: string) => prisma.doctorProfile.findUnique({ where: { userId }, include: { user: true } }),

  encounter: (id: string) => prisma.encounter.findUniqueOrThrow({ where: { id } }),
  updateEncounter: (id: string, data: Prisma.EncounterUncheckedUpdateInput) => prisma.encounter.update({ where: { id }, data }),
  settledPayment: (encounterId: string) => prisma.payment.findFirst({ where: { encounterId, status: { in: ['SUCCESS', 'WAIVED'] } }, select: { id: true } }),
  waiveFee: (data: { userId: string; encounterId: string; amountKobo: number }) => prisma.payment.create({ data: { ...data, status: 'WAIVED', reference: `waived_${data.encounterId}` } }),

  /** Take the consultation off its doctor and put it straight back in a queue. */
  requeue: (encounterId: string, level: TriageLevel, targetHospitalId: string | null, slaDeadline: Date) =>
    prisma.$transaction([
      prisma.encounter.update({ where: { id: encounterId }, data: { doctorId: null, status: 'AWAITING_DOCTOR' } }),
      prisma.handoff.create({ data: { encounterId, triageLevel: level, targetHospitalId, slaDeadline, reason: 'Previous doctor is no longer available' } }),
    ]),
};
