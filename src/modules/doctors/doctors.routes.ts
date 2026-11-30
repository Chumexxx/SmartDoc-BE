import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../core/database/prisma.js';
import { defineRoute, idParam, okResponse } from '../../core/http/define-route.js';
import { badRequest, forbidden, notFound } from '../../core/errors/app-error.js';
import { audit } from '../audit/audit.service.js';
import { hospitalIdsWhere } from '../../core/access/policies.js';
import { endMembership } from '../hospitals/membership.service.js';

export const doctorsRouter = Router();
const M = '/doctors';

defineRoute(doctorsRouter, M, {
  method: 'post',
  path: '/me/duty',
  summary: 'Go on or off duty (on-duty doctors receive new cases)',
  tags: ['Doctors'],
  permissions: ['duty:toggle:self'],
  body: z.object({ onDuty: z.boolean() }).strict(),
  response: z.object({ onDuty: z.boolean() }),
  handler: async ({ auth, body, req }) => {
    const doc = await prisma.doctorProfile.findUnique({ where: { userId: auth.userId } });
    if (!doc) throw notFound('Doctor profile');
    if (body.onDuty && doc.verificationStatus !== 'VERIFIED') throw forbidden('Your licence must be verified before you can go on duty');
    if (body.onDuty && !(await hospitalIdsWhere(auth.userId, ['DOCTOR'])).length) throw forbidden('You must be an active member of a hospital');
    const updated = await prisma.doctorProfile.update({ where: { userId: auth.userId }, data: { onDuty: body.onDuty, onDutySince: body.onDuty ? new Date() : null } });
    await audit(req, { action: body.onDuty ? 'doctor.duty.on' : 'doctor.duty.off', resourceType: 'doctor', resourceId: auth.userId });
    return { onDuty: updated.onDuty };
  },
});

defineRoute(doctorsRouter, M, {
  method: 'patch',
  path: '/me',
  summary: 'Update your doctor profile',
  tags: ['Doctors'],
  permissions: ['profile:update:self', 'duty:toggle:self'],
  body: z
    .object({
      specialty: z.string().trim().max(100),
      bio: z.string().trim().max(1000),
      yearsOfExperience: z.number().int().min(0).max(70),
      languages: z.array(z.enum(['en', 'pcm', 'yo', 'ha', 'ig'])).max(5),
    })
    .partial()
    .strict(),
  response: okResponse,
  handler: async ({ auth, body }) => {
    await prisma.doctorProfile.update({ where: { userId: auth.userId }, data: body });
    return { ok: true as const };
  },
});

const doctorCard = z.object({
  id: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  specialty: z.string().nullable(),
  languages: z.array(z.string()),
  hospitals: z.array(z.object({ id: z.string(), name: z.string() })),
  onDuty: z.boolean(),
});

defineRoute(doctorsRouter, M, {
  method: 'get',
  path: '',
  summary: 'Verified doctors (e.g. to book an appointment)',
  tags: ['Doctors'],
  query: z.object({ hospitalId: z.uuid().optional(), specialty: z.string().trim().max(100).optional() }),
  response: z.array(doctorCard),
  handler: async ({ query }) => {
    const rows = await prisma.doctorProfile.findMany({
      where: {
        verificationStatus: 'VERIFIED',
        ...(query.specialty ? { specialty: { contains: query.specialty, mode: 'insensitive' as const } } : {}),
        user: {
          status: 'ACTIVE',
          memberships: { some: { role: 'DOCTOR', active: true, ...(query.hospitalId ? { hospitalId: query.hospitalId } : {}), hospital: { verificationStatus: 'VERIFIED' } } },
        },
      },
      include: { user: { include: { memberships: { where: { role: 'DOCTOR', active: true }, include: { hospital: { select: { id: true, name: true } } } } } } },
      take: 100,
    });
    return rows.map((d) => ({
      id: d.userId,
      firstName: d.user.firstName,
      lastName: d.user.lastName,
      specialty: d.specialty,
      languages: d.languages,
      hospitals: d.user.memberships.map((m) => m.hospital),
      onDuty: d.onDuty,
    }));
  },
});

// ─── Availability ──────────────────────────────────────────────────────────

const slotDto = z.object({ id: z.string(), startsAt: z.string(), endsAt: z.string(), booked: z.boolean() });

defineRoute(doctorsRouter, M, {
  method: 'get',
  path: '/:id/availability',
  summary: 'Open appointment slots for a doctor in the next 30 days',
  tags: ['Doctors'],
  params: idParam,
  response: z.array(slotDto),
  handler: async ({ params }) => {
    const now = new Date();
    const until = new Date(Date.now() + 30 * 86400_000);
    const [slots, appts] = await Promise.all([
      prisma.availabilitySlot.findMany({ where: { doctorId: params.id, endsAt: { gt: now }, startsAt: { lt: until } }, orderBy: { startsAt: 'asc' } }),
      prisma.appointment.findMany({ where: { doctorId: params.id, status: 'BOOKED', startsAt: { gte: now, lt: until } }, select: { startsAt: true, endsAt: true } }),
    ]);
    return slots.map((s) => ({
      id: s.id,
      startsAt: s.startsAt.toISOString(),
      endsAt: s.endsAt.toISOString(),
      booked: appts.some((a) => a.startsAt < s.endsAt && a.endsAt > s.startsAt),
    }));
  },
});

defineRoute(doctorsRouter, M, {
  method: 'post',
  path: '/me/availability',
  summary: 'Add bookable slots (each 15–120 minutes)',
  tags: ['Doctors'],
  permissions: ['availability:manage:self'],
  status: 201,
  body: z
    .object({ slots: z.array(z.object({ startsAt: z.iso.datetime(), endsAt: z.iso.datetime() })).min(1).max(100) })
    .strict(),
  response: z.object({ created: z.number() }),
  handler: async ({ auth, body }) => {
    const slots = body.slots.map((s) => ({ startsAt: new Date(s.startsAt), endsAt: new Date(s.endsAt) }));
    for (const s of slots) {
      const mins = (s.endsAt.getTime() - s.startsAt.getTime()) / 60_000;
      if (mins < 15 || mins > 120) throw badRequest('Each slot must be between 15 and 120 minutes');
      if (s.startsAt < new Date()) throw badRequest('Slots must be in the future');
    }
    const existing = await prisma.availabilitySlot.findMany({ where: { doctorId: auth.userId, endsAt: { gt: new Date() } } });
    const all = [...existing.map((e) => ({ startsAt: e.startsAt, endsAt: e.endsAt })), ...slots].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    for (let i = 1; i < all.length; i++) if (all[i]!.startsAt < all[i - 1]!.endsAt) throw badRequest('Slots overlap');
    const r = await prisma.availabilitySlot.createMany({ data: slots.map((s) => ({ doctorId: auth.userId, ...s })) });
    return { created: r.count };
  },
});

defineRoute(doctorsRouter, M, {
  method: 'delete',
  path: '/me/availability/:id',
  summary: 'Remove a slot',
  tags: ['Doctors'],
  permissions: ['availability:manage:self'],
  params: idParam,
  handler: async ({ auth, params }) => {
    const r = await prisma.availabilitySlot.deleteMany({ where: { id: params.id, doctorId: auth.userId } });
    if (!r.count) throw notFound('Slot');
  },
});

// ─── The doctor's hospitals ─────────────────────────────────────────────────

defineRoute(doctorsRouter, M, {
  method: 'get',
  path: '/me/hospitals',
  summary: 'Hospitals you work at, and ones you have left (with when and why)',
  tags: ['Doctors'],
  permissions: ['duty:toggle:self'],
  response: z.array(
    z.object({
      hospitalId: z.string(),
      name: z.string(),
      city: z.string().nullable(),
      state: z.string().nullable(),
      active: z.boolean(),
      joinedAt: z.string(),
      endedAt: z.string().nullable(),
      endedBy: z.enum(['HOSPITAL', 'DOCTOR', 'ADMIN']).nullable(),
      endReason: z.string().nullable(),
      openConsultations: z.number(),
    }),
  ),
  handler: async ({ auth }) => {
    const rows = await prisma.hospitalMembership.findMany({
      where: { userId: auth.userId, role: 'DOCTOR' },
      include: { hospital: { select: { name: true, city: true, state: true } } },
      orderBy: [{ active: 'desc' }, { joinedAt: 'desc' }],
    });
    const open = await prisma.encounter.groupBy({ by: ['hospitalId'], where: { doctorId: auth.userId, status: { in: ['WITH_DOCTOR', 'AWAITING_PAYMENT'] } }, _count: true });
    return rows.map((m) => ({
      hospitalId: m.hospitalId,
      name: m.hospital.name,
      city: m.hospital.city,
      state: m.hospital.state,
      active: m.active,
      joinedAt: m.joinedAt.toISOString(),
      endedAt: m.endedAt?.toISOString() ?? null,
      endedBy: m.endedBy,
      endReason: m.endReason,
      openConsultations: m.active ? (open.find((o) => o.hospitalId === m.hospitalId)?._count ?? 0) : 0,
    }));
  },
});

defineRoute(doctorsRouter, M, {
  method: 'post',
  path: '/me/hospitals/:hospitalId/resign',
  summary: 'Leave a hospital. Your open consultations there are passed to its other doctors; to return, the hospital invites you again.',
  tags: ['Doctors'],
  permissions: ['duty:toggle:self'],
  params: z.object({ hospitalId: z.uuid() }),
  body: z.object({ reason: z.string().trim().max(500).optional() }).strict(),
  response: z.object({ ok: z.literal(true), requeued: z.number() }),
  handler: async ({ auth, params, body, req }) => {
    const r = await endMembership({ hospitalId: params.hospitalId, userId: auth.userId, by: 'DOCTOR', actorId: auth.userId, reason: body.reason ?? null });
    await audit(req, { action: 'doctor.hospital.resign', resourceType: 'hospital', resourceId: params.hospitalId, metadata: { requeued: r.requeued } });
    return { ok: true as const, requeued: r.requeued };
  },
});
