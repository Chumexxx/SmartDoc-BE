import type { Prisma } from '@prisma/client';

/** An appointment with the two people in it (enough to show names, never clinical detail). */
export const appointmentPeople = {
  patient: { select: { id: true, firstName: true, lastName: true, role: true } },
  doctor: { select: { id: true, firstName: true, lastName: true, role: true } },
} as const satisfies Prisma.AppointmentInclude;
export type AppointmentWithPeople = Prisma.AppointmentGetPayload<{ include: typeof appointmentPeople }>;

export type AppointmentChange = 'CANCELLED' | 'COMPLETED' | 'NO_SHOW';
