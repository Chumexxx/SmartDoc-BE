import type { Prisma } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';

/** Data access for doctor profiles, availability slots and the doctor's hospital memberships. */
export const doctorsRepository = {
  findProfile: (userId: string) => prisma.doctorProfile.findUnique({ where: { userId } }),
  setDuty: (userId: string, onDuty: boolean) => prisma.doctorProfile.update({ where: { userId }, data: { onDuty, onDutySince: onDuty ? new Date() : null } }),
  updateProfile: (userId: string, data: Prisma.DoctorProfileUpdateInput) => prisma.doctorProfile.update({ where: { userId }, data }),

  listVerified: (filter: { hospitalId?: string; specialty?: string }) =>
    prisma.doctorProfile.findMany({
      where: {
        verificationStatus: 'VERIFIED',
        ...(filter.specialty ? { specialty: { contains: filter.specialty, mode: 'insensitive' as const } } : {}),
        user: {
          status: 'ACTIVE',
          memberships: { some: { role: 'DOCTOR', active: true, ...(filter.hospitalId ? { hospitalId: filter.hospitalId } : {}), hospital: { verificationStatus: 'VERIFIED' } } },
        },
      },
      include: { user: { include: { memberships: { where: { role: 'DOCTOR', active: true }, include: { hospital: { select: { id: true, name: true } } } } } } },
      take: 100,
    }),

  slotsBetween: (doctorId: string, from: Date, until: Date) =>
    prisma.availabilitySlot.findMany({ where: { doctorId, endsAt: { gt: from }, startsAt: { lt: until } }, orderBy: { startsAt: 'asc' } }),
  bookedBetween: (doctorId: string, from: Date, until: Date) =>
    prisma.appointment.findMany({ where: { doctorId, status: 'BOOKED', startsAt: { gte: from, lt: until } }, select: { startsAt: true, endsAt: true } }),
  futureSlots: (doctorId: string) => prisma.availabilitySlot.findMany({ where: { doctorId, endsAt: { gt: new Date() } } }),
  createSlots: (doctorId: string, slots: { startsAt: Date; endsAt: Date }[]) => prisma.availabilitySlot.createMany({ data: slots.map((s) => ({ doctorId, ...s })) }),
  deleteSlot: (doctorId: string, id: string) => prisma.availabilitySlot.deleteMany({ where: { id, doctorId } }),

  memberships: (userId: string) =>
    prisma.hospitalMembership.findMany({
      where: { userId, role: 'DOCTOR' },
      include: { hospital: { select: { name: true, city: true, state: true } } },
      orderBy: [{ active: 'desc' }, { joinedAt: 'desc' }],
    }),
  openConsultationsByHospital: (doctorId: string) =>
    prisma.encounter.groupBy({ by: ['hospitalId'], where: { doctorId, status: { in: ['WITH_DOCTOR', 'AWAITING_PAYMENT'] } }, _count: true }),
};
