import { Prisma } from '@prisma/client';
import { prisma } from '../database/prisma.js';
import { appointmentPeople, type AppointmentChange } from '../models/appointments.model.js';

/** Data access for appointments and doctors' open slots. */
export const appointmentsRepository = {
  findSlot: (id: string) => prisma.availabilitySlot.findUnique({ where: { id } }),

  patientOwnsEncounter: async (encounterId: string, patientId: string) =>
    !!(await prisma.encounter.findFirst({ where: { id: encounterId, patientId }, select: { id: true } })),

  /**
   * Book atomically: returns null if the doctor already has an overlapping booking. Two bookings racing for the same
   * time make Postgres abort one serializable transaction (P2034); it is retried, and the retry sees the other booking.
   */
  async bookIfFree(data: { patientId: string; doctorId: string; hospitalId: string | null; encounterId?: string; startsAt: Date; endsAt: Date; reason?: string }) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await prisma.$transaction(
          async (tx) => {
            const clash = await tx.appointment.findFirst({ where: { doctorId: data.doctorId, status: 'BOOKED', startsAt: { lt: data.endsAt }, endsAt: { gt: data.startsAt } } });
            if (clash) return null;
            return tx.appointment.create({ data, include: appointmentPeople });
          },
          { isolationLevel: 'Serializable' },
        );
      } catch (err) {
        const conflict = err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034';
        if (!conflict || attempt >= 3) throw err;
      }
    }
  },

  listFor: (userId: string, upcoming: boolean) =>
    prisma.appointment.findMany({
      where: { OR: [{ patientId: userId }, { doctorId: userId }], ...(upcoming ? { endsAt: { gte: new Date() }, status: 'BOOKED' as const } : {}) },
      include: appointmentPeople,
      orderBy: { startsAt: upcoming ? 'asc' : 'desc' },
      take: 100,
    }),

  findById: (id: string) => prisma.appointment.findUnique({ where: { id } }),

  setStatus: (id: string, status: AppointmentChange) => prisma.appointment.update({ where: { id }, data: { status }, include: appointmentPeople }),
};
