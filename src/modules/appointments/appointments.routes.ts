import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { defineRoute, idParam } from '../../lib/route.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { audit } from '../audit/audit.service.js';
import { notify } from '../notifications/notify.js';
import { personDto, toPersonDto } from '../users/user.dto.js';
import { hospitalIdsWhere } from '../../auth/policies.js';

export const appointmentsRouter = Router();
const M = '/appointments';

const appointmentDto = z.object({
  id: z.string(),
  patient: personDto,
  doctor: personDto,
  hospitalId: z.string().nullable(),
  encounterId: z.string().nullable(),
  startsAt: z.string(),
  endsAt: z.string(),
  reason: z.string().nullable(),
  status: z.enum(['BOOKED', 'CANCELLED', 'COMPLETED', 'NO_SHOW']),
});

const include = {
  patient: { select: { id: true, firstName: true, lastName: true, role: true } },
  doctor: { select: { id: true, firstName: true, lastName: true, role: true } },
} as const;
type Row = Awaited<ReturnType<typeof prisma.appointment.findFirstOrThrow<{ include: typeof include }>>>;
const toDto = (a: Row) => ({
  id: a.id,
  patient: toPersonDto(a.patient),
  doctor: toPersonDto(a.doctor),
  hospitalId: a.hospitalId,
  encounterId: a.encounterId,
  startsAt: a.startsAt.toISOString(),
  endsAt: a.endsAt.toISOString(),
  reason: a.reason,
  status: a.status,
});

defineRoute(appointmentsRouter, M, {
  method: 'post',
  path: '',
  summary: 'Book an appointment in one of a doctor’s open slots',
  tags: ['Appointments'],
  permissions: ['appointments:book'],
  status: 201,
  body: z.object({ slotId: z.uuid(), reason: z.string().trim().max(300).optional(), encounterId: z.uuid().optional() }).strict(),
  response: appointmentDto,
  handler: async ({ auth, body, req }) => {
    const slot = await prisma.availabilitySlot.findUnique({ where: { id: body.slotId } });
    if (!slot || slot.startsAt < new Date()) throw notFound('Slot');
    if (body.encounterId) {
      const e = await prisma.encounter.findFirst({ where: { id: body.encounterId, patientId: auth.userId } });
      if (!e) throw badRequest('Unknown consultation');
    }
    const hospitals = await hospitalIdsWhere(slot.doctorId, ['DOCTOR']);
    const appt = await prisma.$transaction(async (tx) => {
      const clash = await tx.appointment.findFirst({
        where: { doctorId: slot.doctorId, status: 'BOOKED', startsAt: { lt: slot.endsAt }, endsAt: { gt: slot.startsAt } },
      });
      if (clash) throw conflict('That time has just been booked. Pick another slot.');
      return tx.appointment.create({
        data: { patientId: auth.userId, doctorId: slot.doctorId, hospitalId: hospitals[0] ?? null, encounterId: body.encounterId, startsAt: slot.startsAt, endsAt: slot.endsAt, reason: body.reason },
        include,
      });
    }, { isolationLevel: 'Serializable' });
    await notify([slot.doctorId], { type: 'appointment.booked', title: 'New appointment', body: `Booked for ${slot.startsAt.toLocaleString('en-NG', { timeZone: 'Africa/Lagos' })}.`, data: { appointmentId: appt.id } });
    await audit(req, { action: 'appointment.book', resourceType: 'appointment', resourceId: appt.id, patientId: auth.userId });
    return toDto(appt);
  },
});

defineRoute(appointmentsRouter, M, {
  method: 'get',
  path: '',
  summary: 'Your appointments (as patient or doctor)',
  tags: ['Appointments'],
  query: z.object({ upcoming: z.coerce.boolean().default(true) }),
  response: z.array(appointmentDto),
  handler: async ({ auth, query }) => {
    const rows = await prisma.appointment.findMany({
      where: {
        OR: [{ patientId: auth.userId }, { doctorId: auth.userId }],
        ...(query.upcoming ? { endsAt: { gte: new Date() }, status: 'BOOKED' } : {}),
      },
      include,
      orderBy: { startsAt: query.upcoming ? 'asc' : 'desc' },
      take: 100,
    });
    return rows.map(toDto);
  },
});

defineRoute(appointmentsRouter, M, {
  method: 'patch',
  path: '/:id',
  summary: 'Cancel (patient or doctor) or mark completed / no-show (doctor)',
  tags: ['Appointments'],
  params: idParam,
  body: z.object({ status: z.enum(['CANCELLED', 'COMPLETED', 'NO_SHOW']) }).strict(),
  response: appointmentDto,
  handler: async ({ auth, params, body, req }) => {
    const a = await prisma.appointment.findUnique({ where: { id: params.id } });
    if (!a || (a.patientId !== auth.userId && a.doctorId !== auth.userId)) throw notFound('Appointment');
    if (body.status !== 'CANCELLED' && a.doctorId !== auth.userId) throw badRequest('Only the doctor can mark this');
    if (a.status !== 'BOOKED') throw badRequest('This appointment can no longer be changed');
    const updated = await prisma.appointment.update({ where: { id: a.id }, data: { status: body.status }, include });
    if (body.status === 'CANCELLED') {
      const other = a.patientId === auth.userId ? a.doctorId : a.patientId;
      await notify([other], { type: 'appointment.cancelled', title: 'Appointment cancelled', body: 'An appointment was cancelled.', data: { appointmentId: a.id } });
    }
    await audit(req, { action: `appointment.${body.status.toLowerCase()}`, resourceType: 'appointment', resourceId: a.id, patientId: a.patientId });
    return toDto(updated);
  },
});
