import type { EncounterStatus, Prisma, TriageLevel } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { encounterPeopleInclude } from '../encounters/encounter.dto.js';

const ACTIVE_STATUSES: EncounterStatus[] = ['AWAITING_DOCTOR', 'AWAITING_PAYMENT', 'WITH_DOCTOR'];
const page = (p: { page: number; pageSize: number }) => ({ skip: (p.page - 1) * p.pageSize, take: p.pageSize });

/** Data access for hospitals, their members, invitations and monitoring views. */
export const hospitalsRepository = {
  searchVerified: (q: { page: number; pageSize: number; q?: string; state?: string }) =>
    prisma.hospital.findMany({
      where: {
        verificationStatus: 'VERIFIED',
        ...(q.q ? { name: { contains: q.q, mode: 'insensitive' as const } } : {}),
        ...(q.state ? { state: { equals: q.state, mode: 'insensitive' as const } } : {}),
      },
      orderBy: { name: 'asc' },
      ...page(q),
    }),
  findById: (id: string) => prisma.hospital.findUniqueOrThrow({ where: { id } }),
  update: (id: string, data: Prisma.HospitalUpdateInput) => prisma.hospital.update({ where: { id }, data }),
  addDocument: (data: { ownerId: string; hospitalId: string; storageKey: string; mimeType: string; sizeBytes: number }) => prisma.attachment.create({ data }),

  members: (hospitalId: string, filter: { role?: 'ADMIN' | 'DOCTOR'; status: 'active' | 'former' | 'all' }) =>
    prisma.hospitalMembership.findMany({
      where: { hospitalId, ...(filter.role ? { role: filter.role } : {}), ...(filter.status === 'active' ? { active: true } : filter.status === 'former' ? { active: false } : {}) },
      include: { user: { include: { doctorProfile: true } } },
      orderBy: [{ active: 'desc' }, { joinedAt: 'asc' }],
    }),
  openConsultationsByDoctor: (hospitalId: string, doctorIds: string[]) =>
    prisma.encounter.groupBy({ by: ['doctorId'], where: { hospitalId, status: { in: ['WITH_DOCTOR', 'AWAITING_PAYMENT'] }, doctorId: { in: doctorIds } }, _count: true }),
  membership: (userId: string, hospitalId: string) => prisma.hospitalMembership.findUnique({ where: { userId_hospitalId: { userId, hospitalId } } }),
  memberIds: async (hospitalId: string) => (await prisma.hospitalMembership.findMany({ where: { hospitalId }, select: { userId: true } })).map((m) => m.userId),
  setDoctorVerification: (userId: string, decision: 'VERIFIED' | 'REJECTED', verifiedById: string) =>
    prisma.doctorProfile.update({
      where: { userId },
      data: { verificationStatus: decision, verifiedAt: decision === 'VERIFIED' ? new Date() : null, verifiedById, ...(decision === 'REJECTED' ? { onDuty: false } : {}) },
    }),

  invites: (hospitalId: string) => prisma.invite.findMany({ where: { hospitalId }, orderBy: { createdAt: 'desc' }, take: 200 }),
  cancelInvite: (hospitalId: string, id: string) => prisma.invite.updateMany({ where: { id, hospitalId, acceptedAt: null }, data: { revokedAt: new Date() } }),

  async dashboard(hospitalId: string) {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(startOfDay.getTime() + 86400_000);
    const [grouped, waiting, breaches, doctors, consented, apptsToday, closed] = await Promise.all([
      prisma.encounter.groupBy({ by: ['triageLevel'], where: { hospitalId, status: { in: ACTIVE_STATUSES } }, _count: true }),
      prisma.encounter.count({ where: { hospitalId, status: 'AWAITING_DOCTOR' } }),
      prisma.handoff.count({ where: { targetHospitalId: hospitalId, status: { in: ['PENDING', 'ESCALATED'] }, slaDeadline: { lt: new Date() } } }),
      prisma.hospitalMembership.findMany({ where: { hospitalId, role: 'DOCTOR', active: true }, include: { user: { include: { doctorProfile: true } } } }),
      prisma.consent.count({ where: { hospitalId, revokedAt: null } }),
      prisma.appointment.count({ where: { hospitalId, status: 'BOOKED', startsAt: { gte: startOfDay, lt: endOfDay } } }),
      prisma.encounter.count({ where: { hospitalId, status: 'CLOSED', closedAt: { gte: new Date(Date.now() - 7 * 86400_000) } } }),
    ]);
    return { grouped, waiting, breaches, doctors, consented, apptsToday, closed };
  },

  /** Consultations routed here, for patients who consented to this hospital. */
  consentedEncounters: (hospitalId: string, q: { page: number; pageSize: number; status?: EncounterStatus; triageLevel?: TriageLevel }) =>
    prisma.encounter.findMany({
      where: {
        hospitalId,
        ...(q.status ? { status: q.status } : {}),
        ...(q.triageLevel ? { triageLevel: q.triageLevel } : {}),
        patient: { consentsGiven: { some: { hospitalId, revokedAt: null } } },
      },
      include: encounterPeopleInclude,
      orderBy: [{ updatedAt: 'desc' }],
      ...page(q),
    }),

  consentedPatients: (hospitalId: string, q: { page: number; pageSize: number; q?: string }) =>
    prisma.consent.findMany({
      where: {
        hospitalId,
        revokedAt: null,
        ...(q.q ? { patient: { OR: [{ firstName: { contains: q.q, mode: 'insensitive' as const } }, { lastName: { contains: q.q, mode: 'insensitive' as const } }] } } : {}),
      },
      include: {
        patient: {
          include: {
            patientProfile: { select: { dateOfBirth: true, sex: true } },
            patientEncounters: { where: { hospitalId }, orderBy: { createdAt: 'desc' }, take: 1 },
          },
        },
      },
      orderBy: { grantedAt: 'desc' },
      ...page(q),
    }),

  findUser: (id: string) => prisma.user.findUniqueOrThrow({ where: { id } }),
};
