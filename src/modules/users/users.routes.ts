import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../core/database/prisma.js';
import { defineRoute, idParam, okResponse, pageQuery, paginate } from '../../core/http/define-route.js';
import { badRequest, notFound } from '../../core/errors/app-error.js';
import { verifyPassword } from '../auth/password.service.js';
import { verifySecondFactor } from '../auth/mfa.service.js';
import { assertCanDelete, deleteOwnAccount, deletionPreview } from './account-deletion.service.js';
import { decryptNullable } from '../../core/security/crypto.js';
import { audit } from '../audit/audit.service.js';
import { describeAction } from '../audit/audit.model.js';
import { languageEnum, meDto, meInclude, toMeDto } from './user.dto.js';
import { patientProfileDto, patientProfileUpdate, profileInclude, toPatientProfileDto, toProfileWrite } from '../patients/patient.dto.js';

export const usersRouter = Router();
const M = '/me';

defineRoute(usersRouter, M, {
  method: 'get',
  path: '',
  summary: 'The signed-in user',
  tags: ['Me'],
  allowWithoutMfa: true,
  permissions: ['profile:read:self'],
  response: meDto,
  handler: async ({ auth }) => toMeDto(await prisma.user.findUniqueOrThrow({ where: { id: auth.userId }, include: meInclude })),
});

defineRoute(usersRouter, M, {
  method: 'patch',
  path: '',
  summary: 'Update your name, phone or language. Role, status and email cannot be changed here.',
  tags: ['Me'],
  permissions: ['profile:update:self'],
  // .strict() rejects any extra key — this is what stops mass-assignment (e.g. sending `role`).
  body: z
    .object({
      firstName: z.string().trim().min(1).max(100),
      lastName: z.string().trim().min(1).max(100),
      phone: z.string().trim().regex(/^\+[0-9]{10,15}$/, 'Use international format, e.g. +2348012345678').nullable(),
      preferredLanguage: languageEnum,
    })
    .partial()
    .strict(),
  response: meDto,
  handler: async ({ auth, body, req }) => {
    const user = await prisma.user.update({ where: { id: auth.userId }, data: body, include: meInclude });
    await audit(req, { action: 'user.update', resourceType: 'user', resourceId: auth.userId, metadata: { fields: Object.keys(body) } });
    return toMeDto(user);
  },
});

// ─── Patient medical profile ────────────────────────────────────────────────

defineRoute(usersRouter, M, {
  method: 'get',
  path: '/patient-profile',
  summary: 'Your medical profile (patients)',
  tags: ['Me'],
  permissions: ['medical-history:manage:self'],
  response: patientProfileDto,
  handler: async ({ auth, req }) => {
    const p = await prisma.patientProfile.upsert({
      where: { userId: auth.userId },
      update: {},
      create: { userId: auth.userId },
      include: profileInclude,
    });
    await audit(req, { action: 'patient.profile.read', resourceType: 'patient', resourceId: auth.userId, patientId: auth.userId });
    return toPatientProfileDto(p);
  },
});

defineRoute(usersRouter, M, {
  method: 'patch',
  path: '/patient-profile',
  summary: 'Update your medical profile (patients)',
  tags: ['Me'],
  permissions: ['medical-history:manage:self'],
  body: patientProfileUpdate,
  response: patientProfileDto,
  handler: async ({ auth, body, req }) => {
    if (body.preferredHospitalId) {
      const h = await prisma.hospital.findFirst({ where: { id: body.preferredHospitalId, verificationStatus: 'VERIFIED' } });
      if (!h) throw badRequest('Choose a verified hospital');
    }
    const data = toProfileWrite(body);
    const p = await prisma.patientProfile.upsert({
      where: { userId: auth.userId },
      update: data,
      create: { userId: auth.userId, ...data },
      include: profileInclude,
    });
    await audit(req, { action: 'patient.profile.update', resourceType: 'patient', resourceId: auth.userId, patientId: auth.userId, metadata: { fields: Object.keys(body) } });
    return toPatientProfileDto(p);
  },
});

// Allergies / medications / conditions share the same add/remove shape.
const historyKinds = {
  allergies: {
    body: z.object({ substance: z.string().trim().min(1).max(100), reaction: z.string().trim().max(200).optional(), severity: z.enum(['mild', 'moderate', 'severe']).optional() }).strict(),
    create: (patientId: string, b: Record<string, unknown>) => prisma.allergy.create({ data: { patientId, ...(b as { substance: string }) } }),
    remove: (patientId: string, id: string) => prisma.allergy.deleteMany({ where: { id, patientId } }),
  },
  medications: {
    body: z.object({ name: z.string().trim().min(1).max(100), dose: z.string().trim().max(100).optional(), frequency: z.string().trim().max(100).optional() }).strict(),
    create: (patientId: string, b: Record<string, unknown>) => prisma.medication.create({ data: { patientId, ...(b as { name: string }) } }),
    remove: (patientId: string, id: string) => prisma.medication.updateMany({ where: { id, patientId }, data: { active: false } }),
  },
  conditions: {
    body: z.object({ name: z.string().trim().min(1).max(150), diagnosedAt: z.iso.date().optional(), notes: z.string().trim().max(500).optional() }).strict(),
    create: (patientId: string, b: Record<string, unknown>) =>
      prisma.condition.create({
        data: { patientId, ...(b as { name: string }), diagnosedAt: b.diagnosedAt ? new Date(b.diagnosedAt as string) : undefined },
      }),
    remove: (patientId: string, id: string) => prisma.condition.deleteMany({ where: { id, patientId } }),
  },
} as const;

for (const [kind, def] of Object.entries(historyKinds)) {
  defineRoute(usersRouter, M, {
    method: 'post',
    path: `/patient-profile/${kind}`,
    summary: `Add to your ${kind}`,
    tags: ['Me'],
    permissions: ['medical-history:manage:self'],
    status: 201,
    body: def.body,
    response: z.object({ id: z.string() }),
    handler: async ({ auth, body, req }) => {
      await prisma.patientProfile.upsert({ where: { userId: auth.userId }, update: {}, create: { userId: auth.userId } });
      const row = await def.create(auth.userId, body as Record<string, unknown>);
      await audit(req, { action: `patient.${kind}.add`, resourceType: kind, resourceId: row.id, patientId: auth.userId });
      return { id: row.id };
    },
  });
  defineRoute(usersRouter, M, {
    method: 'delete',
    path: `/patient-profile/${kind}/:id`,
    summary: `Remove from your ${kind}`,
    tags: ['Me'],
    permissions: ['medical-history:manage:self'],
    params: idParam,
    handler: async ({ auth, params, req }) => {
      const r = await def.remove(auth.userId, params.id);
      if (r.count === 0) throw notFound('Entry');
      await audit(req, { action: `patient.${kind}.remove`, resourceType: kind, resourceId: params.id, patientId: auth.userId });
    },
  });
}

// ─── Consent (NDPA) ─────────────────────────────────────────────────────────

const consentDto = z.object({
  id: z.string(),
  hospitalId: z.string(),
  hospitalName: z.string(),
  scope: z.enum(['FULL_RECORD', 'ENCOUNTERS_ONLY']),
  grantedAt: z.string(),
  revokedAt: z.string().nullable(),
});

defineRoute(usersRouter, M, {
  method: 'get',
  path: '/consents',
  summary: 'Hospitals you have allowed to see your records',
  tags: ['Me'],
  permissions: ['consent:manage:self'],
  response: z.array(consentDto),
  handler: async ({ auth }) => {
    const rows = await prisma.consent.findMany({
      where: { patientId: auth.userId },
      include: { hospital: { select: { name: true } } },
      orderBy: { grantedAt: 'desc' },
    });
    return rows.map((c) => ({
      id: c.id,
      hospitalId: c.hospitalId,
      hospitalName: c.hospital.name,
      scope: c.scope,
      grantedAt: c.grantedAt.toISOString(),
      revokedAt: c.revokedAt?.toISOString() ?? null,
    }));
  },
});

defineRoute(usersRouter, M, {
  method: 'post',
  path: '/consents',
  summary: 'Allow a hospital to see your records',
  tags: ['Me'],
  permissions: ['consent:manage:self'],
  status: 201,
  body: z.object({ hospitalId: z.uuid(), scope: z.enum(['FULL_RECORD', 'ENCOUNTERS_ONLY']) }).strict(),
  response: z.object({ id: z.string() }),
  handler: async ({ auth, body, req }) => {
    const hospital = await prisma.hospital.findFirst({ where: { id: body.hospitalId, verificationStatus: 'VERIFIED' } });
    if (!hospital) throw notFound('Hospital');
    await prisma.consent.updateMany({ where: { patientId: auth.userId, hospitalId: body.hospitalId, revokedAt: null }, data: { revokedAt: new Date() } });
    const c = await prisma.consent.create({ data: { patientId: auth.userId, hospitalId: body.hospitalId, scope: body.scope } });
    await audit(req, { action: 'consent.grant', resourceType: 'consent', resourceId: c.id, patientId: auth.userId, metadata: { hospitalId: body.hospitalId, scope: body.scope } });
    return { id: c.id };
  },
});

defineRoute(usersRouter, M, {
  method: 'delete',
  path: '/consents/:id',
  summary: 'Withdraw a hospital’s access to your records',
  tags: ['Me'],
  permissions: ['consent:manage:self'],
  params: idParam,
  handler: async ({ auth, params, req }) => {
    const r = await prisma.consent.updateMany({ where: { id: params.id, patientId: auth.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    if (r.count === 0) throw notFound('Consent');
    await audit(req, { action: 'consent.revoke', resourceType: 'consent', resourceId: params.id, patientId: auth.userId });
  },
});

defineRoute(usersRouter, M, {
  method: 'get',
  path: '/access-log',
  summary: 'Who has accessed your health records (patients)',
  tags: ['Me'],
  permissions: ['consent:manage:self'],
  query: pageQuery,
  response: z.array(z.object({ at: z.string(), action: z.string(), description: z.string(), actorName: z.string().nullable(), actorRole: z.string().nullable() })),
  handler: async ({ auth, query }) => {
    const rows = await prisma.auditLog.findMany({
      where: { patientId: auth.userId, actorId: { not: auth.userId } },
      orderBy: { createdAt: 'desc' },
      ...paginate(query),
    });
    const actors = await prisma.user.findMany({
      where: { id: { in: rows.map((r) => r.actorId).filter((x): x is string => !!x) } },
      select: { id: true, firstName: true, lastName: true },
    });
    const byId = new Map(actors.map((a) => [a.id, `${a.firstName} ${a.lastName}`]));
    return rows.map((r) => ({ at: r.createdAt.toISOString(), action: r.action, description: describeAction(r.action), actorName: r.actorId ? byId.get(r.actorId) ?? null : null, actorRole: r.actorRole }));
  },
});

// ─── Data subject rights ────────────────────────────────────────────────────

defineRoute(usersRouter, M, {
  method: 'get',
  path: '/export',
  summary: 'Download a copy of all your data (JSON)',
  tags: ['Me'],
  permissions: ['data:export:self'],
  handler: async ({ auth, req, res }) => {
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: auth.userId },
      include: { patientProfile: { include: profileInclude }, consentsGiven: true, appointmentsAsPatient: true, prescriptions: { include: { items: true } } },
    });
    const encounters = await prisma.encounter.findMany({
      where: { patientId: auth.userId },
      include: { messages: { orderBy: { createdAt: 'asc' } }, triages: true },
    });
    const { passwordHash: _p, mfaSecretEnc: _m, patientProfile, ...account } = user;
    await audit(req, { action: 'data.export', resourceType: 'user', resourceId: auth.userId, patientId: auth.userId });
    res.setHeader('Content-Disposition', 'attachment; filename="smartdoc-my-data.json"');
    res.json({
      exportedAt: new Date().toISOString(),
      account,
      medicalProfile: patientProfile ? toPatientProfileDto(patientProfile) : null,
      encounters: encounters.map((e) => ({
        id: e.id,
        title: e.title,
        status: e.status,
        triageLevel: e.triageLevel,
        createdAt: e.createdAt,
        triage: e.triages,
        messages: e.messages.map((m) => ({ at: m.createdAt, from: m.senderType, type: m.type, text: decryptNullable(m.bodyEnc), transcript: decryptNullable(m.transcriptEnc) })),
      })),
    });
  },
});

defineRoute(usersRouter, M, {
  method: 'post',
  path: '/delete-account',
  summary: 'Delete your account. Needs your password, a second factor if two-step verification is on, and confirm: "DELETE". A hospital’s only administrator must also pass closeHospitals: true (the hospital’s account closes and its doctors lose access).',
  tags: ['Me'],
  permissions: ['data:delete:self'],
  allowWithoutMfa: true,
  body: z
    .object({
      password: z.string().min(1),
      confirm: z.literal('DELETE', { message: 'Type DELETE to confirm' }),
      code: z.string().trim().optional(),
      recoveryCode: z.string().trim().optional(),
      closeHospitals: z.boolean().default(false),
    })
    .strict(),
  response: z.object({ ok: z.literal(true), hospitalsClosed: z.number(), requeued: z.number() }),
  handler: async ({ auth, body, req }) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
    if (!(await verifyPassword(user.passwordHash, body.password))) throw badRequest('Password is incorrect');
    await assertCanDelete(user, { closeHospitals: body.closeHospitals });
    if (user.mfaEnabledAt && !(await verifySecondFactor(user, body))) throw badRequest('Enter a current authenticator code or a recovery code');
    const r = await deleteOwnAccount(user, { closeHospitals: body.closeHospitals });
    await audit(req, { action: 'data.delete', resourceType: 'user', resourceId: auth.userId, patientId: user.role === 'PATIENT' ? auth.userId : null, metadata: { role: user.role, ...r } });
    return { ok: true as const, ...r };
  },
});

defineRoute(usersRouter, M, {
  method: 'get',
  path: '/delete-account',
  summary: 'What deleting your account would do (for the confirmation dialog)',
  tags: ['Me'],
  permissions: ['data:delete:self'],
  allowWithoutMfa: true,
  response: z.object({
    canDelete: z.boolean(),
    blockedReason: z.string().nullable(),
    needsSecondFactor: z.boolean(),
    hospitals: z.array(z.object({ id: z.string(), name: z.string(), role: z.enum(['ADMIN', 'DOCTOR']) })),
    soleAdminOf: z.array(z.object({ id: z.string(), name: z.string(), doctors: z.number() })),
    openConsultations: z.number(),
  }),
  handler: async ({ auth }) => deletionPreview(await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } })),
});

// ─── Devices & notifications ────────────────────────────────────────────────

defineRoute(usersRouter, M, {
  method: 'post',
  path: '/devices',
  summary: 'Register a device for push notifications',
  tags: ['Me'],
  allowWithoutMfa: true,
  permissions: ['devices:manage:self'],
  body: z.object({ token: z.string().min(10).max(500), platform: z.enum(['ios', 'android', 'web']) }).strict(),
  response: okResponse,
  handler: async ({ auth, body }) => {
    await prisma.deviceToken.upsert({
      where: { token: body.token },
      update: { userId: auth.userId, platform: body.platform },
      create: { userId: auth.userId, token: body.token, platform: body.platform },
    });
    return { ok: true as const };
  },
});

defineRoute(usersRouter, M, {
  method: 'delete',
  path: '/devices/:token',
  summary: 'Stop push notifications to a device',
  tags: ['Me'],
  allowWithoutMfa: true,
  permissions: ['devices:manage:self'],
  params: z.object({ token: z.string().min(10).max(500) }),
  handler: async ({ auth, params }) => {
    await prisma.deviceToken.deleteMany({ where: { token: params.token, userId: auth.userId } });
  },
});

const notificationDto = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string(),
  body: z.string(),
  data: z.unknown().nullable(),
  readAt: z.string().nullable(),
  createdAt: z.string(),
});

defineRoute(usersRouter, M, {
  method: 'get',
  path: '/notifications',
  summary: 'Your notifications',
  tags: ['Me'],
  permissions: ['notifications:read:self'],
  query: pageQuery.extend({ unreadOnly: z.coerce.boolean().default(false) }),
  response: z.object({ items: z.array(notificationDto), unreadCount: z.number() }),
  handler: async ({ auth, query }) => {
    const where = { userId: auth.userId, ...(query.unreadOnly ? { readAt: null } : {}) };
    const [items, unreadCount] = await Promise.all([
      prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, ...paginate(query) }),
      prisma.notification.count({ where: { userId: auth.userId, readAt: null } }),
    ]);
    return {
      unreadCount,
      items: items.map((n) => ({ ...n, data: n.data ?? null, readAt: n.readAt?.toISOString() ?? null, createdAt: n.createdAt.toISOString() })),
    };
  },
});

defineRoute(usersRouter, M, {
  method: 'post',
  path: '/notifications/read',
  summary: 'Mark notifications as read (all if no ids given)',
  tags: ['Me'],
  permissions: ['notifications:read:self'],
  body: z.object({ ids: z.array(z.uuid()).max(200).optional() }).strict(),
  response: okResponse,
  handler: async ({ auth, body }) => {
    await prisma.notification.updateMany({
      where: { userId: auth.userId, readAt: null, ...(body.ids ? { id: { in: body.ids } } : {}) },
      data: { readAt: new Date() },
    });
    return { ok: true as const };
  },
});
