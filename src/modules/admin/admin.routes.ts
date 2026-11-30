import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { defineRoute, idParam, okResponse, pageQuery, paginate } from '../../lib/route.js';
import { badRequest, forbidden, notFound } from '../../lib/errors.js';
import type { AuthContext } from '../../auth/middleware.js';
import type { User } from '@prisma/client';
import { revokeAllForUser } from '../../auth/tokens.js';
import { audit, verifyChain } from '../audit/audit.service.js';
import { auditFilters, auditRowDto, queryAudit, toCsv } from '../audit/audit.query.js';
import { sendEmail } from '../../integrations/email.js';
import { roleEnum } from '../users/user.dto.js';

/**
 * Platform administration. Every route here requires the PLATFORM_ADMIN or SUPER_ADMIN role, a session that passed
 * MFA, and (if configured) a request from ADMIN_IP_ALLOWLIST. Admins manage accounts and
 * verification; they cannot read clinical content.
 */
export const adminRouter = Router();
const M = '/admin';
const base = { tags: ['Admin'], admin: true as const };

/**
 * Who may act on whom:
 *  - nobody can suspend, delete or reset the super admin through the API (it is managed from the server CLI)
 *  - only the super admin can act on platform admins
 *  - nobody acts on themselves
 */
function assertCanManage(actor: AuthContext, target: Pick<User, 'id' | 'role'>) {
  if (target.id === actor.userId) throw badRequest('You cannot do this to your own account');
  if (target.role === 'SUPER_ADMIN') throw forbidden('The super admin account cannot be changed from the admin console');
  if (target.role === 'PLATFORM_ADMIN' && actor.role !== 'SUPER_ADMIN') throw forbidden('Only the super admin can manage administrators');
}

defineRoute(adminRouter, M, {
  ...base,
  method: 'get',
  path: '/stats',
  summary: 'Platform counts',
  permissions: ['admin:stats:read'],
  response: z.object({
    users: z.record(z.string(), z.number()),
    hospitals: z.object({ verified: z.number(), pending: z.number() }),
    doctorsPendingVerification: z.number(),
    encountersLast24h: z.number(),
    openHandoffs: z.number(),
    overdueHandoffs: z.number(),
  }),
  handler: async () => {
    const since = new Date(Date.now() - 86400_000);
    const [byRole, verified, pending, docs, enc, open, overdue] = await Promise.all([
      prisma.user.groupBy({ by: ['role'], _count: true, where: { status: { not: 'DEACTIVATED' } } }),
      prisma.hospital.count({ where: { verificationStatus: 'VERIFIED' } }),
      prisma.hospital.count({ where: { verificationStatus: 'PENDING' } }),
      prisma.doctorProfile.count({ where: { verificationStatus: 'PENDING' } }),
      prisma.encounter.count({ where: { createdAt: { gte: since } } }),
      prisma.handoff.count({ where: { status: { in: ['PENDING', 'ESCALATED'] } } }),
      prisma.handoff.count({ where: { status: { in: ['PENDING', 'ESCALATED'] }, slaDeadline: { lt: new Date() } } }),
    ]);
    return {
      users: Object.fromEntries(byRole.map((r) => [r.role, r._count])),
      hospitals: { verified, pending },
      doctorsPendingVerification: docs,
      encountersLast24h: enc,
      openHandoffs: open,
      overdueHandoffs: overdue,
    };
  },
});

const adminUserDto = z.object({
  id: z.string(),
  email: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  role: roleEnum,
  status: z.enum(['PENDING', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED']),
  mfaEnabled: z.boolean(),
  lastLoginAt: z.string().nullable(),
  createdAt: z.string(),
});

defineRoute(adminRouter, M, {
  ...base,
  method: 'get',
  path: '/users',
  summary: 'Search accounts',
  permissions: ['admin:users:read'],
  query: pageQuery.extend({ q: z.string().trim().max(100).optional(), role: roleEnum.optional(), status: z.enum(['PENDING', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED']).optional() }),
  response: z.object({ items: z.array(adminUserDto), total: z.number() }),
  handler: async ({ query }) => {
    const where = {
      ...(query.role ? { role: query.role } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.q
        ? {
            OR: [
              { email: { contains: query.q, mode: 'insensitive' as const } },
              { firstName: { contains: query.q, mode: 'insensitive' as const } },
              { lastName: { contains: query.q, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };
    const [items, total] = await Promise.all([prisma.user.findMany({ where, orderBy: { createdAt: 'desc' }, ...paginate(query) }), prisma.user.count({ where })]);
    return {
      total,
      items: items.map((u) => ({
        id: u.id,
        email: u.email,
        firstName: u.firstName,
        lastName: u.lastName,
        role: u.role,
        status: u.status,
        mfaEnabled: !!u.mfaEnabledAt,
        lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
        createdAt: u.createdAt.toISOString(),
      })),
    };
  },
});

defineRoute(adminRouter, M, {
  ...base,
  method: 'post',
  path: '/users/:id/status',
  summary: 'Suspend or reactivate an account (suspending signs it out everywhere)',
  permissions: ['admin:users:manage'],
  params: idParam,
  body: z.object({ status: z.enum(['ACTIVE', 'SUSPENDED']), reason: z.string().trim().min(3).max(500) }).strict(),
  response: okResponse,
  handler: async ({ auth, params, body, req }) => {
    const user = await prisma.user.findUnique({ where: { id: params.id } });
    if (!user || user.status === 'DEACTIVATED') throw notFound('User');
    assertCanManage(auth, user);
    await prisma.user.update({ where: { id: user.id }, data: { status: body.status } });
    if (body.status === 'SUSPENDED') {
      await revokeAllForUser(user.id);
      await prisma.doctorProfile.updateMany({ where: { userId: user.id }, data: { onDuty: false } });
    }
    await audit(req, { action: `admin.user.${body.status.toLowerCase()}`, resourceType: 'user', resourceId: user.id, metadata: { reason: body.reason } });
    return { ok: true as const };
  },
});

defineRoute(adminRouter, M, {
  ...base,
  method: 'post',
  path: '/users/:id/reset-mfa',
  summary: 'Clear a user’s authenticator so they can set it up again (e.g. lost phone)',
  permissions: ['admin:users:manage'],
  params: idParam,
  body: z.object({ reason: z.string().trim().min(3).max(500) }).strict(),
  response: okResponse,
  handler: async ({ auth, params, body, req }) => {
    const user = await prisma.user.findUnique({ where: { id: params.id } });
    if (!user) throw notFound('User');
    assertCanManage(auth, user);
    await prisma.user.update({ where: { id: user.id }, data: { mfaEnabledAt: null, mfaSecretEnc: null } });
    await revokeAllForUser(user.id);
    await sendEmail({ to: user.email, subject: 'Your SmartDoc two-factor authentication was reset', text: `Hi ${user.firstName},\n\nAn administrator reset two-factor authentication on your account. You'll be asked to set it up again when you next sign in.\n\nIf you didn't ask for this, contact support immediately.` });
    await audit(req, { action: 'admin.user.reset_mfa', resourceType: 'user', resourceId: user.id, metadata: { reason: body.reason } });
    return { ok: true as const };
  },
});

defineRoute(adminRouter, M, {
  ...base,
  method: 'post',
  path: '/users/:id/delete',
  summary: 'Delete an account: personal details are erased and the user is signed out (admins cannot delete admins or the super admin)',
  permissions: ['admin:users:manage'],
  params: idParam,
  body: z.object({ reason: z.string().trim().min(3).max(500) }).strict(),
  response: okResponse,
  handler: async ({ auth, params, body, req }) => {
    const user = await prisma.user.findUnique({ where: { id: params.id } });
    if (!user || user.status === 'DEACTIVATED') throw notFound('User');
    assertCanManage(auth, user);
    await prisma.$transaction([
      prisma.user.update({
        where: { id: user.id },
        data: { status: 'DEACTIVATED', email: `deleted+${user.id}@smartdoc.invalid`, phone: null, firstName: 'Deleted', lastName: 'User', passwordHash: null, mfaSecretEnc: null, mfaEnabledAt: null },
      }),
      prisma.patientProfile.updateMany({ where: { userId: user.id }, data: { addressEnc: null, emergencyContactName: null, emergencyContactPhoneEnc: null, insuranceNumberEnc: null } }),
      prisma.doctorProfile.updateMany({ where: { userId: user.id }, data: { onDuty: false } }),
      prisma.hospitalMembership.updateMany({ where: { userId: user.id }, data: { active: false } }),
      prisma.deviceToken.deleteMany({ where: { userId: user.id } }),
    ]);
    await revokeAllForUser(user.id);
    await audit(req, { action: 'admin.user.delete', resourceType: 'user', resourceId: user.id, metadata: { reason: body.reason, previousRole: user.role } });
    return { ok: true as const };
  },
});

defineRoute(adminRouter, M, {
  ...base,
  method: 'post',
  path: '/users/:id/promote',
  summary: 'Make an existing user a platform administrator (super admin only)',
  permissions: ['admin:admins:manage'],
  params: idParam,
  body: z.object({ reason: z.string().trim().min(3).max(500) }).strict(),
  response: okResponse,
  handler: async ({ auth, params, body, req }) => {
    const user = await prisma.user.findUnique({ where: { id: params.id } });
    if (!user || user.status !== 'ACTIVE' || !user.emailVerifiedAt) throw notFound('Active, verified user');
    if (user.role === 'PLATFORM_ADMIN' || user.role === 'SUPER_ADMIN') throw badRequest('This user is already an administrator');
    assertCanManage(auth, user);
    await prisma.$transaction([
      prisma.user.update({ where: { id: user.id }, data: { role: 'PLATFORM_ADMIN', roleBeforeAdmin: user.role } }),
      prisma.doctorProfile.updateMany({ where: { userId: user.id }, data: { onDuty: false } }),
    ]);
    // Existing sessions carry the old role; force a fresh sign-in (and MFA enrolment) as an admin.
    await revokeAllForUser(user.id);
    await sendEmail({
      to: user.email,
      subject: 'You are now a SmartDoc administrator',
      text: `Hi ${user.firstName},\n\nYou have been made a SmartDoc platform administrator. Sign in again; you'll be asked to set up two-step verification before you can use the admin console.\n\nIf you weren't expecting this, contact the SmartDoc super admin immediately.`,
    });
    await audit(req, { action: 'admin.user.promote', resourceType: 'user', resourceId: user.id, metadata: { reason: body.reason, fromRole: user.role } });
    return { ok: true as const };
  },
});

defineRoute(adminRouter, M, {
  ...base,
  method: 'post',
  path: '/users/:id/demote',
  summary: 'Remove a platform administrator, restoring their previous role (super admin only)',
  permissions: ['admin:admins:manage'],
  params: idParam,
  body: z.object({ reason: z.string().trim().min(3).max(500) }).strict(),
  response: okResponse,
  handler: async ({ auth, params, body, req }) => {
    const user = await prisma.user.findUnique({ where: { id: params.id } });
    if (!user || user.role !== 'PLATFORM_ADMIN') throw notFound('Administrator');
    assertCanManage(auth, user);
    const restored = user.roleBeforeAdmin ?? 'PATIENT';
    await prisma.user.update({ where: { id: user.id }, data: { role: restored, roleBeforeAdmin: null } });
    await revokeAllForUser(user.id);
    await audit(req, { action: 'admin.user.demote', resourceType: 'user', resourceId: user.id, metadata: { reason: body.reason, toRole: restored } });
    return { ok: true as const };
  },
});

const adminHospitalDto = z.object({
  id: z.string(),
  name: z.string(),
  registrationNumber: z.string(),
  email: z.string(),
  state: z.string().nullable(),
  verificationStatus: z.enum(['PENDING', 'VERIFIED', 'REJECTED']),
  documentIds: z.array(z.string()),
  createdAt: z.string(),
});

defineRoute(adminRouter, M, {
  ...base,
  method: 'get',
  path: '/hospitals',
  summary: 'Hospitals by verification status',
  permissions: ['admin:hospitals:verify'],
  query: pageQuery.extend({ status: z.enum(['PENDING', 'VERIFIED', 'REJECTED']).default('PENDING') }),
  response: z.array(adminHospitalDto),
  handler: async ({ query }) => {
    const rows = await prisma.hospital.findMany({ where: { verificationStatus: query.status }, include: { documents: { select: { id: true } } }, orderBy: { createdAt: 'asc' }, ...paginate(query) });
    return rows.map((h) => ({
      id: h.id,
      name: h.name,
      registrationNumber: h.registrationNumber,
      email: h.email,
      state: h.state,
      verificationStatus: h.verificationStatus,
      documentIds: h.documents.map((d) => d.id),
      createdAt: h.createdAt.toISOString(),
    }));
  },
});

defineRoute(adminRouter, M, {
  ...base,
  method: 'post',
  path: '/hospitals/:id/verification',
  summary: 'Approve or reject a hospital after checking its registration',
  permissions: ['admin:hospitals:verify'],
  params: idParam,
  body: z.object({ decision: z.enum(['VERIFIED', 'REJECTED']), note: z.string().trim().max(500).optional() }).strict(),
  response: okResponse,
  handler: async ({ params, body, req }) => {
    const h = await prisma.hospital.findUnique({ where: { id: params.id }, include: { memberships: { where: { role: 'ADMIN' }, include: { user: true } } } });
    if (!h) throw notFound('Hospital');
    await prisma.hospital.update({ where: { id: h.id }, data: { verificationStatus: body.decision, verifiedAt: body.decision === 'VERIFIED' ? new Date() : null } });
    for (const m of h.memberships) {
      await sendEmail({
        to: m.user.email,
        subject: body.decision === 'VERIFIED' ? `${h.name} is verified on SmartDoc` : `Update on ${h.name}'s SmartDoc registration`,
        text:
          body.decision === 'VERIFIED'
            ? `Hi ${m.user.firstName},\n\n${h.name} has been verified. You can now invite doctors and staff and start receiving patients.`
            : `Hi ${m.user.firstName},\n\nWe couldn't verify ${h.name} yet.${body.note ? `\n\nReason: ${body.note}` : ''}\n\nReply to this email with any corrected documents.`,
      });
    }
    await audit(req, { action: 'admin.hospital.verification', resourceType: 'hospital', resourceId: h.id, metadata: { decision: body.decision, note: body.note } });
    return { ok: true as const };
  },
});

defineRoute(adminRouter, M, {
  ...base,
  method: 'get',
  path: '/doctors/pending',
  summary: 'Doctors awaiting licence verification',
  permissions: ['admin:doctors:verify'],
  response: z.array(z.object({ userId: z.string(), firstName: z.string(), lastName: z.string(), email: z.string(), mdcnLicenseNumber: z.string(), specialty: z.string().nullable(), hospitals: z.array(z.string()) })),
  handler: async () => {
    const rows = await prisma.doctorProfile.findMany({
      where: { verificationStatus: 'PENDING' },
      include: { user: { include: { memberships: { include: { hospital: { select: { name: true } } } } } } },
      take: 200,
    });
    return rows.map((d) => ({
      userId: d.userId,
      firstName: d.user.firstName,
      lastName: d.user.lastName,
      email: d.user.email,
      mdcnLicenseNumber: d.mdcnLicenseNumber,
      specialty: d.specialty,
      hospitals: d.user.memberships.map((m) => m.hospital.name),
    }));
  },
});

defineRoute(adminRouter, M, {
  ...base,
  method: 'post',
  path: '/doctors/:id/verification',
  summary: 'Record the outcome of checking a doctor’s MDCN licence',
  permissions: ['admin:doctors:verify'],
  params: idParam,
  body: z.object({ decision: z.enum(['VERIFIED', 'REJECTED']), note: z.string().trim().max(500).optional() }).strict(),
  response: okResponse,
  handler: async ({ auth, params, body, req }) => {
    const r = await prisma.doctorProfile.updateMany({
      where: { userId: params.id },
      data: { verificationStatus: body.decision, verifiedAt: body.decision === 'VERIFIED' ? new Date() : null, verifiedById: auth.userId, ...(body.decision === 'REJECTED' ? { onDuty: false } : {}) },
    });
    if (!r.count) throw notFound('Doctor');
    await audit(req, { action: 'admin.doctor.verification', resourceType: 'doctor', resourceId: params.id, metadata: { decision: body.decision, note: body.note } });
    return { ok: true as const };
  },
});

defineRoute(adminRouter, M, {
  ...base,
  method: 'get',
  path: '/audit',
  summary: 'Audit log: who did what, to whose record, when and from where. Reading it is itself audited.',
  permissions: ['admin:audit:read'],
  query: auditFilters,
  response: z.object({ items: z.array(auditRowDto), total: z.number() }),
  handler: async ({ query, req }) => {
    const result = await queryAudit(query);
    await audit(req, { action: 'admin.audit.read', resourceType: 'audit', metadata: { filters: { ...query } } });
    return result;
  },
});

defineRoute(adminRouter, M, {
  ...base,
  method: 'get',
  path: '/audit/verify',
  summary: 'Recompute the audit hash chain and report whether any entry was altered, inserted or removed',
  permissions: ['admin:audit:read'],
  response: z.object({ ok: z.boolean(), checked: z.number(), unchained: z.number(), firstBrokenId: z.string().nullable(), problem: z.string().nullable(), lastHash: z.string().nullable(), verifiedAt: z.string() }),
  handler: async ({ req }) => {
    const report = await verifyChain();
    await audit(req, { action: 'admin.audit.verify', resourceType: 'audit', metadata: { ok: report.ok, checked: report.checked, firstBrokenId: report.firstBrokenId } });
    return { ...report, verifiedAt: new Date().toISOString() };
  },
});

defineRoute(adminRouter, M, {
  ...base,
  method: 'get',
  path: '/audit/export',
  summary: 'Download matching audit entries as CSV (up to 10,000 rows)',
  permissions: ['admin:audit:read'],
  query: auditFilters.omit({ page: true, pageSize: true }),
  handler: async ({ query, req, res }) => {
    const { items, total } = await queryAudit({ ...query, page: 1, pageSize: 10_000 });
    await audit(req, { action: 'admin.audit.export', resourceType: 'audit', metadata: { filters: { ...query }, rows: items.length, total } });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="smartdoc-audit-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(toCsv(items));
  },
});
