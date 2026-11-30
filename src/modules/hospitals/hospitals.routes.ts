import { Router } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { defineRoute, okResponse, pageQuery, paginate } from '../../core/http/define-route.js';
import { badRequest, notFound } from '../../core/errors/app-error.js';
import { assertHospitalRole } from '../../core/access/policies.js';
import { audit } from '../audit/audit.service.js';
import { auditFilters, auditRowDto, queryAudit } from '../audit/audit.query.js';
import { createInvite, inviteInput, parseRoster } from './invite.service.js';
import { endMembership } from './membership.service.js';
import { closeHospital } from '../users/account-deletion.service.js';
import { verifyPassword } from '../auth/password.service.js';
import { verifySecondFactor } from '../auth/mfa.service.js';
import { DOC_TYPES, ROSTER_TYPES, memoryUpload, putObject, sniffType } from '../files/storage.service.js';
import { encounterPeopleInclude, encounterStatusEnum, encounterSummaryDto, toEncounterSummary, triageLevelEnum } from '../encounters/encounter.dto.js';
import { ageFrom } from '../patients/patient.dto.js';

export const hospitalsRouter = Router();
const M = '/hospitals';
const hospitalParam = z.object({ hospitalId: z.uuid() });

const hospitalCard = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  specialties: z.array(z.string()),
  emergencyServices: z.boolean(),
  verified: z.boolean(),
});

const hospitalDetail = hospitalCard.extend({
  registrationNumber: z.string(),
  email: z.string(),
  phone: z.string().nullable(),
  address: z.string().nullable(),
  website: z.string().nullable(),
  description: z.string().nullable(),
  bedCapacity: z.number().nullable(),
  accreditation: z.string().nullable(),
  consultationFeeKobo: z.number().nullable(),
  verificationStatus: z.enum(['PENDING', 'VERIFIED', 'REJECTED']),
});

type HospitalRow = Prisma.HospitalGetPayload<object>;
const toCard = (h: HospitalRow) => ({
  id: h.id,
  name: h.name,
  city: h.city,
  state: h.state,
  specialties: h.specialties,
  emergencyServices: h.emergencyServices,
  verified: h.verificationStatus === 'VERIFIED',
});
const toDetail = (h: HospitalRow) => ({
  ...toCard(h),
  registrationNumber: h.registrationNumber,
  email: h.email,
  phone: h.phone,
  address: h.address,
  website: h.website,
  description: h.description,
  bedCapacity: h.bedCapacity,
  accreditation: h.accreditation,
  consultationFeeKobo: h.consultationFeeKobo,
  verificationStatus: h.verificationStatus,
});

defineRoute(hospitalsRouter, M, {
  method: 'get',
  path: '',
  summary: 'Search verified hospitals (e.g. to choose one or grant consent)',
  tags: ['Hospitals'],
  query: pageQuery.extend({ q: z.string().trim().max(100).optional(), state: z.string().trim().max(100).optional() }),
  response: z.array(hospitalCard),
  handler: async ({ query }) => {
    const rows = await prisma.hospital.findMany({
      where: {
        verificationStatus: 'VERIFIED',
        ...(query.q ? { name: { contains: query.q, mode: 'insensitive' as const } } : {}),
        ...(query.state ? { state: { equals: query.state, mode: 'insensitive' as const } } : {}),
      },
      orderBy: { name: 'asc' },
      ...paginate(query),
    });
    return rows.map(toCard);
  },
});

defineRoute(hospitalsRouter, M, {
  method: 'get',
  path: '/:hospitalId',
  summary: 'Hospital details (members of the hospital)',
  tags: ['Hospitals'],
  permissions: ['hospital:read'],
  params: hospitalParam,
  response: hospitalDetail,
  handler: async ({ auth, params }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    return toDetail(await prisma.hospital.findUniqueOrThrow({ where: { id: params.hospitalId } }));
  },
});

defineRoute(hospitalsRouter, M, {
  method: 'patch',
  path: '/:hospitalId',
  summary: 'Update hospital details (hospital admins)',
  tags: ['Hospitals'],
  permissions: ['hospital:update'],
  params: hospitalParam,
  body: z
    .object({
      name: z.string().trim().min(2).max(200),
      phone: z.string().trim().max(20),
      address: z.string().trim().max(300),
      city: z.string().trim().max(100),
      state: z.string().trim().max(100),
      website: z.url().max(255),
      description: z.string().trim().max(2000),
      specialties: z.array(z.string().trim().min(1).max(100)).max(50),
      emergencyServices: z.boolean(),
      bedCapacity: z.number().int().min(0).max(100000),
      accreditation: z.string().trim().max(255),
      consultationFeeKobo: z.number().int().min(0).max(100_000_000),
    })
    .partial()
    .strict(),
  response: hospitalDetail,
  handler: async ({ auth, params, body, req }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    const h = await prisma.hospital.update({ where: { id: params.hospitalId }, data: body });
    await audit(req, { action: 'hospital.update', resourceType: 'hospital', resourceId: h.id, metadata: { fields: Object.keys(body) } });
    return toDetail(h);
  },
});

defineRoute(hospitalsRouter, M, {
  method: 'post',
  path: '/:hospitalId/documents',
  summary: 'Upload an accreditation / registration document (PDF or image) for verification',
  tags: ['Hospitals'],
  permissions: ['hospital:update'],
  params: hospitalParam,
  multipart: true,
  body: z.object({}),
  middleware: [memoryUpload(10).single('file')],
  status: 201,
  response: z.object({ id: z.string() }),
  handler: async ({ auth, params, req }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    if (!req.file) throw badRequest('Attach a file');
    const mimeType = await sniffType(req.file, DOC_TYPES);
    const storageKey = await putObject(req.file.buffer);
    const a = await prisma.attachment.create({
      data: { ownerId: auth.userId, hospitalId: params.hospitalId, storageKey, mimeType, sizeBytes: req.file.size },
    });
    await audit(req, { action: 'hospital.document.upload', resourceType: 'attachment', resourceId: a.id });
    return { id: a.id };
  },
});

// ─── Members & invites ─────────────────────────────────────────────────────

const memberDto = z.object({
  userId: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  email: z.string(),
  role: z.enum(['ADMIN', 'DOCTOR']),
  /** Currently has access through this hospital */
  active: z.boolean(),
  you: z.boolean(),
  joinedAt: z.string(),
  endedAt: z.string().nullable(),
  endedBy: z.enum(['HOSPITAL', 'DOCTOR', 'ADMIN']).nullable(),
  endReason: z.string().nullable(),
  /** Open consultations this doctor has at the hospital right now */
  openConsultations: z.number(),
  doctor: z
    .object({
      mdcnLicenseNumber: z.string(),
      specialty: z.string().nullable(),
      verificationStatus: z.enum(['PENDING', 'VERIFIED', 'REJECTED']),
      onDuty: z.boolean(),
    })
    .nullable(),
});

defineRoute(hospitalsRouter, M, {
  method: 'get',
  path: '/:hospitalId/members',
  summary: 'The hospital’s doctors and administrators, including people who have left (with when and why)',
  tags: ['Hospitals'],
  permissions: ['hospital:read'],
  params: hospitalParam,
  query: z.object({ role: z.enum(['ADMIN', 'DOCTOR']).optional(), status: z.enum(['active', 'former', 'all']).default('all') }),
  response: z.array(memberDto),
  handler: async ({ auth, params, query }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    const rows = await prisma.hospitalMembership.findMany({
      where: {
        hospitalId: params.hospitalId,
        ...(query.role ? { role: query.role } : {}),
        ...(query.status === 'active' ? { active: true } : query.status === 'former' ? { active: false } : {}),
      },
      include: { user: { include: { doctorProfile: true } } },
      orderBy: [{ active: 'desc' }, { joinedAt: 'asc' }],
    });
    const open = await prisma.encounter.groupBy({
      by: ['doctorId'],
      where: { hospitalId: params.hospitalId, status: { in: ['WITH_DOCTOR', 'AWAITING_PAYMENT'] }, doctorId: { in: rows.map((r) => r.userId) } },
      _count: true,
    });
    return rows.map((m) => ({
      userId: m.userId,
      firstName: m.user.firstName,
      lastName: m.user.lastName,
      email: m.user.email,
      role: m.role,
      active: m.active && m.user.status === 'ACTIVE',
      you: m.userId === auth.userId,
      joinedAt: m.joinedAt.toISOString(),
      endedAt: m.endedAt?.toISOString() ?? null,
      endedBy: m.endedBy,
      endReason: m.endReason,
      openConsultations: open.find((o) => o.doctorId === m.userId)?._count ?? 0,
      doctor: m.user.doctorProfile
        ? {
            mdcnLicenseNumber: m.user.doctorProfile.mdcnLicenseNumber,
            specialty: m.user.doctorProfile.specialty,
            verificationStatus: m.user.doctorProfile.verificationStatus,
            onDuty: m.user.doctorProfile.onDuty,
          }
        : null,
    }));
  },
});

defineRoute(hospitalsRouter, M, {
  method: 'post',
  path: '/:hospitalId/members/:userId/revoke',
  summary: 'End a doctor’s (or co-administrator’s) access to this hospital. Their open consultations go back to your queue. To take them back, invite them again.',
  tags: ['Hospitals'],
  permissions: ['hospital:members:manage'],
  params: hospitalParam.extend({ userId: z.uuid() }),
  body: z.object({ reason: z.string().trim().min(3).max(500) }).strict(),
  response: z.object({ ok: z.literal(true), requeued: z.number() }),
  handler: async ({ auth, params, body, req }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    if (params.userId === auth.userId) throw badRequest('You cannot remove yourself. Ask another administrator, or contact SmartDoc support.');
    const r = await endMembership({ hospitalId: params.hospitalId, userId: params.userId, by: 'HOSPITAL', actorId: auth.userId, reason: body.reason });
    await audit(req, { action: 'hospital.member.revoke', resourceType: 'user', resourceId: params.userId, metadata: { hospitalId: params.hospitalId, role: r.role, reason: body.reason, requeued: r.requeued } });
    return { ok: true as const, requeued: r.requeued };
  },
});

defineRoute(hospitalsRouter, M, {
  method: 'post',
  path: '/:hospitalId/doctors/:userId/verification',
  summary: 'Record the outcome of checking a doctor’s MDCN licence',
  tags: ['Hospitals'],
  permissions: ['hospital:doctors:verify'],
  params: hospitalParam.extend({ userId: z.uuid() }),
  body: z.object({ decision: z.enum(['VERIFIED', 'REJECTED']), note: z.string().trim().max(500).optional() }).strict(),
  response: okResponse,
  handler: async ({ auth, params, body, req }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    const membership = await prisma.hospitalMembership.findUnique({ where: { userId_hospitalId: { userId: params.userId, hospitalId: params.hospitalId } } });
    if (!membership || membership.role !== 'DOCTOR' || !membership.active) throw notFound('Doctor');
    await prisma.doctorProfile.update({
      where: { userId: params.userId },
      data: {
        verificationStatus: body.decision,
        verifiedAt: body.decision === 'VERIFIED' ? new Date() : null,
        verifiedById: auth.userId,
        ...(body.decision === 'REJECTED' ? { onDuty: false } : {}),
      },
    });
    await audit(req, { action: 'doctor.verification', resourceType: 'doctor', resourceId: params.userId, metadata: { decision: body.decision, note: body.note } });
    return { ok: true as const };
  },
});

const inviteDto = z.object({
  id: z.string(),
  email: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  role: z.enum(['ADMIN', 'DOCTOR']),
  status: z.enum(['PENDING', 'ACCEPTED', 'EXPIRED', 'REVOKED']),
  createdAt: z.string(),
});

defineRoute(hospitalsRouter, M, {
  method: 'get',
  path: '/:hospitalId/invites',
  summary: 'Invitations sent by the hospital',
  tags: ['Hospitals'],
  permissions: ['hospital:members:manage'],
  params: hospitalParam,
  response: z.array(inviteDto),
  handler: async ({ auth, params }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    const rows = await prisma.invite.findMany({ where: { hospitalId: params.hospitalId }, orderBy: { createdAt: 'desc' }, take: 200 });
    const now = new Date();
    return rows.map((i) => ({
      id: i.id,
      email: i.email,
      firstName: i.firstName,
      lastName: i.lastName,
      role: i.role,
      status: i.acceptedAt ? ('ACCEPTED' as const) : i.revokedAt ? ('REVOKED' as const) : i.expiresAt < now ? ('EXPIRED' as const) : ('PENDING' as const),
      createdAt: i.createdAt.toISOString(),
    }));
  },
});

defineRoute(hospitalsRouter, M, {
  method: 'post',
  path: '/:hospitalId/invites',
  summary: 'Invite a doctor or another administrator by email (existing SmartDoc doctors join with their account)',
  tags: ['Hospitals'],
  permissions: ['hospital:members:manage'],
  params: hospitalParam,
  body: inviteInput,
  status: 201,
  response: z.object({ id: z.string() }),
  handler: async ({ auth, params, body, req }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    const { invite } = await createInvite(params.hospitalId, auth.userId, body);
    await audit(req, { action: 'invite.create', resourceType: 'invite', resourceId: invite.id, metadata: { role: body.role } });
    return { id: invite.id };
  },
});

defineRoute(hospitalsRouter, M, {
  method: 'post',
  path: '/:hospitalId/invites/import',
  summary: 'Invite many people from a CSV or Excel roster (columns: first name, last name, email, specialty, role)',
  tags: ['Hospitals'],
  permissions: ['hospital:members:manage'],
  params: hospitalParam,
  multipart: true,
  body: z.object({}),
  middleware: [memoryUpload(2).single('file')],
  response: z.object({ invited: z.number(), skipped: z.array(z.object({ row: z.number(), message: z.string() })) }),
  handler: async ({ auth, params, req }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    if (!req.file) throw badRequest('Attach a CSV or Excel file');
    const mime = await sniffType(req.file, [...ROSTER_TYPES, 'application/zip']);
    let parsed;
    try {
      parsed = parseRoster(req.file.buffer, mime === 'application/zip' ? ROSTER_TYPES[1]! : mime);
    } catch (e) {
      throw badRequest(e instanceof Error ? e.message : 'Could not read this file');
    }
    const skipped = [...parsed.errors];
    let invited = 0;
    for (const [i, row] of parsed.rows.entries()) {
      try {
        await createInvite(params.hospitalId, auth.userId, row); // existing doctors are invited to join with their account
        invited++;
      } catch (e) {
        skipped.push({ row: i + 2, message: e instanceof Error ? e.message : 'Could not invite' });
      }
    }
    await audit(req, { action: 'invite.import', resourceType: 'hospital', resourceId: params.hospitalId, metadata: { invited, skipped: skipped.length } });
    return { invited, skipped };
  },
});

defineRoute(hospitalsRouter, M, {
  method: 'delete',
  path: '/:hospitalId/invites/:inviteId',
  summary: 'Cancel an invitation',
  tags: ['Hospitals'],
  permissions: ['hospital:members:manage'],
  params: hospitalParam.extend({ inviteId: z.uuid() }),
  handler: async ({ auth, params, req }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    const r = await prisma.invite.updateMany({ where: { id: params.inviteId, hospitalId: params.hospitalId, acceptedAt: null }, data: { revokedAt: new Date() } });
    if (!r.count) throw notFound('Invitation');
    await audit(req, { action: 'invite.revoke', resourceType: 'invite', resourceId: params.inviteId });
  },
});

// ─── Monitoring ────────────────────────────────────────────────────────────

const ACTIVE_STATUSES = ['AWAITING_DOCTOR', 'AWAITING_PAYMENT', 'WITH_DOCTOR'] as const;

defineRoute(hospitalsRouter, M, {
  method: 'get',
  path: '/:hospitalId/dashboard',
  summary: 'Live overview: active cases by triage level, SLA breaches, doctors on duty',
  tags: ['Hospitals'],
  permissions: ['hospital:dashboard'],
  params: hospitalParam,
  response: z.object({
    activeByTriage: z.object({ RED: z.number(), ORANGE: z.number(), YELLOW: z.number(), GREEN: z.number() }),
    waitingForDoctor: z.number(),
    slaBreaches: z.number(),
    doctorsOnDuty: z.number(),
    doctorsTotal: z.number(),
    doctorsPendingVerification: z.number(),
    consentedPatients: z.number(),
    appointmentsToday: z.number(),
    closedLast7Days: z.number(),
  }),
  handler: async ({ auth, params }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    const hospitalId = params.hospitalId;
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(startOfDay.getTime() + 86400_000);

    const [grouped, waiting, breaches, doctors, consented, apptsToday, closed] = await Promise.all([
      prisma.encounter.groupBy({ by: ['triageLevel'], where: { hospitalId, status: { in: [...ACTIVE_STATUSES] } }, _count: true }),
      prisma.encounter.count({ where: { hospitalId, status: 'AWAITING_DOCTOR' } }),
      prisma.handoff.count({ where: { targetHospitalId: hospitalId, status: { in: ['PENDING', 'ESCALATED'] }, slaDeadline: { lt: new Date() } } }),
      prisma.hospitalMembership.findMany({ where: { hospitalId, role: 'DOCTOR', active: true }, include: { user: { include: { doctorProfile: true } } } }),
      prisma.consent.count({ where: { hospitalId, revokedAt: null } }),
      prisma.appointment.count({ where: { hospitalId, status: 'BOOKED', startsAt: { gte: startOfDay, lt: endOfDay } } }),
      prisma.encounter.count({ where: { hospitalId, status: 'CLOSED', closedAt: { gte: new Date(Date.now() - 7 * 86400_000) } } }),
    ]);
    const activeByTriage = { RED: 0, ORANGE: 0, YELLOW: 0, GREEN: 0 };
    for (const g of grouped) if (g.triageLevel) activeByTriage[g.triageLevel] = g._count;
    return {
      activeByTriage,
      waitingForDoctor: waiting,
      slaBreaches: breaches,
      doctorsOnDuty: doctors.filter((d) => d.user.doctorProfile?.onDuty).length,
      doctorsTotal: doctors.length,
      doctorsPendingVerification: doctors.filter((d) => d.user.doctorProfile?.verificationStatus === 'PENDING').length,
      consentedPatients: consented,
      appointmentsToday: apptsToday,
      closedLast7Days: closed,
    };
  },
});

defineRoute(hospitalsRouter, M, {
  method: 'get',
  path: '/:hospitalId/encounters',
  summary: 'Consultations routed to this hospital (only for patients who consented)',
  tags: ['Hospitals'],
  permissions: ['hospital:dashboard'],
  params: hospitalParam,
  query: pageQuery.extend({ status: encounterStatusEnum.optional(), triageLevel: triageLevelEnum.optional() }),
  response: z.array(encounterSummaryDto),
  handler: async ({ auth, params, query, req }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    const rows = await prisma.encounter.findMany({
      where: {
        hospitalId: params.hospitalId,
        ...(query.status ? { status: query.status } : {}),
        ...(query.triageLevel ? { triageLevel: query.triageLevel } : {}),
        patient: { consentsGiven: { some: { hospitalId: params.hospitalId, revokedAt: null } } },
      },
      include: encounterPeopleInclude,
      orderBy: [{ updatedAt: 'desc' }],
      ...paginate(query),
    });
    await audit(req, { action: 'hospital.encounters.list', resourceType: 'hospital', resourceId: params.hospitalId, metadata: { count: rows.length } });
    return rows.map(toEncounterSummary);
  },
});

defineRoute(hospitalsRouter, M, {
  method: 'get',
  path: '/:hospitalId/patients',
  summary: 'Patients who have granted this hospital access',
  tags: ['Hospitals'],
  permissions: ['hospital:patients:read'],
  params: hospitalParam,
  query: pageQuery.extend({ q: z.string().trim().max(100).optional() }),
  response: z.array(
    z.object({
      id: z.string(),
      firstName: z.string(),
      lastName: z.string(),
      ageYears: z.number().nullable(),
      sex: z.string().nullable(),
      scope: z.enum(['FULL_RECORD', 'ENCOUNTERS_ONLY']),
      lastEncounterAt: z.string().nullable(),
      lastTriageLevel: triageLevelEnum.nullable(),
    }),
  ),
  handler: async ({ auth, params, query, req }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    const consents = await prisma.consent.findMany({
      where: {
        hospitalId: params.hospitalId,
        revokedAt: null,
        ...(query.q
          ? { patient: { OR: [{ firstName: { contains: query.q, mode: 'insensitive' as const } }, { lastName: { contains: query.q, mode: 'insensitive' as const } }] } }
          : {}),
      },
      include: {
        patient: {
          include: {
            patientProfile: { select: { dateOfBirth: true, sex: true } },
            patientEncounters: { where: { hospitalId: params.hospitalId }, orderBy: { createdAt: 'desc' }, take: 1 },
          },
        },
      },
      orderBy: { grantedAt: 'desc' },
      ...paginate(query),
    });
    await audit(req, { action: 'hospital.patients.list', resourceType: 'hospital', resourceId: params.hospitalId, metadata: { count: consents.length } });
    return consents.map((c) => ({
      id: c.patient.id,
      firstName: c.patient.firstName,
      lastName: c.patient.lastName,
      ageYears: ageFrom(c.patient.patientProfile?.dateOfBirth),
      sex: c.patient.patientProfile?.sex ?? null,
      scope: c.scope,
      lastEncounterAt: c.patient.patientEncounters[0]?.createdAt.toISOString() ?? null,
      lastTriageLevel: c.patient.patientEncounters[0]?.triageLevel ?? null,
    }));
  },
});

defineRoute(hospitalsRouter, M, {
  method: 'get',
  path: '/:hospitalId/audit',
  summary: 'Access log for actions taken by this hospital’s members',
  tags: ['Hospitals'],
  permissions: ['hospital:audit:read'],
  params: hospitalParam,
  query: auditFilters,
  response: z.object({ items: z.array(auditRowDto), total: z.number() }),
  handler: async ({ auth, params, query, req }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    // Scoped to actions taken by this hospital's own members (current and former).
    const members = await prisma.hospitalMembership.findMany({ where: { hospitalId: params.hospitalId }, select: { userId: true } });
    const result = await queryAudit(query, members.map((m) => m.userId));
    await audit(req, { action: 'hospital.audit.read', resourceType: 'hospital', resourceId: params.hospitalId });
    return result;
  },
});

defineRoute(hospitalsRouter, M, {
  method: 'post',
  path: '/:hospitalId/close',
  summary: 'Close the hospital’s SmartDoc account. All its doctors and administrators lose access through it; open cases go to other doctors; patients’ consent ends. Confirm by typing the hospital’s name, with your password (and a code if you use two-step verification).',
  tags: ['Hospitals'],
  permissions: ['hospital:update'],
  params: hospitalParam,
  body: z.object({ confirmName: z.string().trim(), password: z.string().min(1), code: z.string().trim().optional(), recoveryCode: z.string().trim().optional(), reason: z.string().trim().max(500).optional() }).strict(),
  response: z.object({ ok: z.literal(true), doctorsRemoved: z.number(), adminAccountsClosed: z.number(), requeued: z.number() }),
  handler: async ({ auth, params, body, req }) => {
    await assertHospitalRole(auth, params.hospitalId, ['ADMIN']);
    const [hospital, user] = await Promise.all([prisma.hospital.findUniqueOrThrow({ where: { id: params.hospitalId } }), prisma.user.findUniqueOrThrow({ where: { id: auth.userId } })]);
    if (body.confirmName.toLowerCase() !== hospital.name.toLowerCase()) throw badRequest('Type the hospital’s name exactly to confirm');
    if (!(await verifyPassword(user.passwordHash, body.password))) throw badRequest('Your password is incorrect');
    if (user.mfaEnabledAt && !(await verifySecondFactor(user, body))) throw badRequest('Enter a current authenticator code or a recovery code');
    // Audit before closing: closing may close this administrator's own account too.
    await audit(req, { action: 'hospital.close', resourceType: 'hospital', resourceId: hospital.id, metadata: { reason: body.reason ?? null } });
    const r = await closeHospital(hospital.id, auth.userId, 'HOSPITAL', body.reason ?? null);
    return { ok: true as const, ...r };
  },
});
