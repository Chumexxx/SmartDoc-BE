import { Router } from 'express';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../core/database/prisma.js';
import { env } from '../../config/env.js';
import { defineRoute, idParam, okResponse } from '../../core/http/define-route.js';
import { badRequest, forbidden, notFound } from '../../core/errors/app-error.js';
import { decryptJson, encryptJson } from '../../core/security/crypto.js';
import { activeHospitalIds, doctorHospitals, hospitalIdsWhere, isEncounterParticipant, loadAccessibleEncounter, patientAccess } from '../../core/access/policies.js';
import { audit } from '../audit/audit.service.js';
import { acceptHandoff } from '../handoffs/handoff.service.js';
import { generateSummary } from '../ai/ai.service.js';
import { clinicalSummary, type ClinicalSummaryContent } from '../ai/llm.client.js';
import { SEVERITY } from '../triage/triage.model.js';
import { emitToEncounter, emitToUser } from '../../realtime/socket.js';
import { notify } from '../notifications/notification.service.js';
import { systemMessage } from '../encounters/message.service.js';
import { createCallToken } from '../../integrations/livekit.js';
import { encounterPeopleInclude, encounterSummaryDto, toEncounterSummary, toTriageDto, triageDto, triageLevelEnum } from '../encounters/encounter.dto.js';
import { patientProfileDto, profileInclude, toPatientProfileDto } from '../patients/patient.dto.js';
import { personDto, toPersonDto } from '../users/user.dto.js';
import { renderPrescriptionPdf } from './prescription-pdf.service.js';

export const clinicalRouter = Router();
const M = '/clinical';

// ─── Queue ─────────────────────────────────────────────────────────────────

const queueItem = z.object({
  encounterId: z.string(),
  handoffId: z.string(),
  triageLevel: triageLevelEnum,
  slaDeadline: z.string(),
  overdue: z.boolean(),
  escalationCount: z.number(),
  waitingSince: z.string(),
  chiefComplaint: z.string().nullable(),
  title: z.string(),
  language: z.string(),
  patient: z.object({ firstName: z.string(), ageYears: z.number().nullable(), sex: z.string().nullable() }),
  targetedToMyHospital: z.boolean(),
});

defineRoute(clinicalRouter, M, {
  method: 'get',
  path: '/queue',
  summary: 'Cases waiting for a doctor that you can take, most urgent first',
  tags: ['Clinical'],
  permissions: ['queue:read'],
  response: z.array(queueItem),
  handler: async ({ auth }) => {
    const doctor = await prisma.doctorProfile.findUnique({ where: { userId: auth.userId } });
    if (doctor?.verificationStatus !== 'VERIFIED') return [];
    const myHospitals = await hospitalIdsWhere(auth.userId, ['DOCTOR']);
    if (!myHospitals.length) return []; // doctors take cases through a hospital
    const rows = await prisma.handoff.findMany({
      where: { status: { in: ['PENDING', 'ESCALATED'] }, OR: [{ targetHospitalId: null }, { targetHospitalId: { in: myHospitals } }] },
      include: { encounter: { include: { patient: { include: { patientProfile: { select: { dateOfBirth: true, sex: true } } } } } } },
      take: 100,
    });
    const now = Date.now();
    return rows
      .map((h) => ({
        encounterId: h.encounterId,
        handoffId: h.id,
        triageLevel: h.triageLevel,
        slaDeadline: h.slaDeadline.toISOString(),
        overdue: h.slaDeadline.getTime() < now,
        escalationCount: h.escalationCount,
        waitingSince: h.createdAt.toISOString(),
        chiefComplaint: h.encounter.chiefComplaint,
        title: h.encounter.title,
        language: h.encounter.language,
        patient: {
          firstName: h.encounter.patient.firstName,
          ageYears: h.encounter.patient.patientProfile?.dateOfBirth
            ? Math.floor((now - h.encounter.patient.patientProfile.dateOfBirth.getTime()) / (365.25 * 86400_000))
            : null,
          sex: h.encounter.patient.patientProfile?.sex ?? null,
        },
        targetedToMyHospital: !!h.targetHospitalId,
      }))
      .sort((a, b) => SEVERITY[b.triageLevel] - SEVERITY[a.triageLevel] || a.slaDeadline.localeCompare(b.slaDeadline));
  },
});

defineRoute(clinicalRouter, M, {
  method: 'post',
  path: '/encounters/:id/accept',
  summary: 'Take a waiting case',
  tags: ['Clinical'],
  permissions: ['encounters:accept'],
  params: idParam,
  response: z.object({ status: z.enum(['AWAITING_PAYMENT', 'WITH_DOCTOR']), feeKobo: z.number() }),
  handler: async ({ auth, params, req }) => {
    const result = await acceptHandoff(auth.userId, params.id);
    const e = await prisma.encounter.findUniqueOrThrow({ where: { id: params.id } });
    await audit(req, { action: 'encounter.accept', resourceType: 'encounter', resourceId: params.id, patientId: e.patientId });
    return result;
  },
});

// ─── Summary & triage ──────────────────────────────────────────────────────

const summaryDto = z.object({
  id: z.string(),
  content: clinicalSummary,
  modelVersion: z.string().nullable(),
  approvedAt: z.string().nullable(),
  createdAt: z.string(),
  triageHistory: z.array(triageDto),
});

async function summaryFor(encounterId: string) {
  const [s, triages] = await Promise.all([
    prisma.clinicalSummary.findFirst({ where: { encounterId }, orderBy: { createdAt: 'desc' } }),
    prisma.triageAssessment.findMany({ where: { encounterId }, orderBy: { createdAt: 'asc' } }),
  ]);
  if (!s) return null;
  return {
    id: s.id,
    content: decryptJson<ClinicalSummaryContent>(s.contentEnc),
    modelVersion: s.modelVersion,
    approvedAt: s.approvedAt?.toISOString() ?? null,
    createdAt: s.createdAt.toISOString(),
    triageHistory: triages.map(toTriageDto),
  };
}

async function loadClinicianEncounter(auth: Parameters<typeof loadAccessibleEncounter>[0], id: string) {
  const e = await loadAccessibleEncounter(auth, id);
  if (auth.role === 'PATIENT') throw notFound('Consultation');
  return e;
}

defineRoute(clinicalRouter, M, {
  method: 'get',
  path: '/encounters/:id/summary',
  summary: 'AI handover note and triage history for a case',
  tags: ['Clinical'],
  permissions: ['patients:read'],
  params: idParam,
  query: z.object({ regenerate: z.coerce.boolean().default(false) }),
  response: summaryDto.nullable(),
  handler: async ({ auth, params, query, req }) => {
    const e = await loadClinicianEncounter(auth, params.id);
    if (query.regenerate || !(await prisma.clinicalSummary.count({ where: { encounterId: e.id } }))) {
      await generateSummary(e.id).catch(() => null);
    }
    await audit(req, { action: 'encounter.summary.read', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return summaryFor(e.id);
  },
});

defineRoute(clinicalRouter, M, {
  method: 'put',
  path: '/encounters/:id/summary',
  summary: 'Edit and approve the handover note (assigned doctor)',
  tags: ['Clinical'],
  permissions: ['summaries:approve'],
  params: idParam,
  body: z.object({ content: clinicalSummary }).strict(),
  response: summaryDto,
  handler: async ({ auth, params, body, req }) => {
    const e = await loadClinicianEncounter(auth, params.id);
    if (e.doctorId !== auth.userId) throw forbidden('Only the assigned doctor can approve the note');
    await prisma.clinicalSummary.create({
      data: { encounterId: e.id, contentEnc: encryptJson(body.content), modelVersion: 'doctor', approvedById: auth.userId, approvedAt: new Date() },
    });
    await audit(req, { action: 'encounter.summary.approve', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return (await summaryFor(e.id))!;
  },
});

defineRoute(clinicalRouter, M, {
  method: 'post',
  path: '/encounters/:id/triage',
  summary: 'Override the triage level (assigned doctor)',
  tags: ['Clinical'],
  permissions: ['triage:override'],
  params: idParam,
  body: z.object({ level: triageLevelEnum, rationale: z.string().trim().min(3).max(1000) }).strict(),
  response: okResponse,
  handler: async ({ auth, params, body, req }) => {
    const e = await loadClinicianEncounter(auth, params.id);
    if (e.doctorId !== auth.userId) throw forbidden('Only the assigned doctor can change triage');
    await prisma.$transaction([
      prisma.triageAssessment.create({ data: { encounterId: e.id, level: body.level, redFlags: [], rationale: body.rationale, source: 'doctor', modelVersion: auth.userId } }),
      prisma.encounter.update({ where: { id: e.id }, data: { triageLevel: body.level } }),
    ]);
    emitToEncounter(e.id, 'encounter:updated', { id: e.id, triageLevel: body.level });
    await audit(req, { action: 'encounter.triage.override', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId, metadata: { level: body.level } });
    return { ok: true as const };
  },
});

// ─── Patient records: see the end of this file (after prescriptions, which they include) ───

// ─── Prescriptions ─────────────────────────────────────────────────────────

const prescriptionItem = z.object({
  drugName: z.string().trim().min(1).max(150),
  strength: z.string().trim().max(50).optional(),
  dose: z.string().trim().min(1).max(100),
  route: z.string().trim().max(50).optional(),
  frequency: z.string().trim().min(1).max(100),
  durationDays: z.number().int().min(1).max(365).optional(),
  instructions: z.string().trim().max(500).optional(),
});

const prescriptionDto = z.object({
  id: z.string(),
  encounterId: z.string(),
  doctor: personDto,
  issuedAt: z.string(),
  revokedAt: z.string().nullable(),
  notes: z.string().nullable(),
  items: z.array(prescriptionItem.extend({ id: z.string(), strength: z.string().nullable(), route: z.string().nullable(), durationDays: z.number().nullable(), instructions: z.string().nullable() })),
});

const rxInclude = { items: true, doctor: { select: { id: true, firstName: true, lastName: true, role: true } } } as const;
type RxRow = Awaited<ReturnType<typeof prisma.prescription.findFirstOrThrow<{ include: typeof rxInclude }>>>;
const toRxDto = (r: RxRow) => ({
  id: r.id,
  encounterId: r.encounterId,
  doctor: toPersonDto(r.doctor),
  issuedAt: r.issuedAt.toISOString(),
  revokedAt: r.revokedAt?.toISOString() ?? null,
  notes: r.notes,
  items: r.items.map((i) => ({ id: i.id, drugName: i.drugName, strength: i.strength, dose: i.dose, route: i.route, frequency: i.frequency, durationDays: i.durationDays, instructions: i.instructions })),
});

defineRoute(clinicalRouter, M, {
  method: 'post',
  path: '/encounters/:id/prescriptions',
  summary: 'Issue a prescription (assigned doctor, consultation in progress)',
  tags: ['Clinical'],
  permissions: ['prescriptions:issue'],
  params: idParam,
  status: 201,
  body: z.object({ items: z.array(prescriptionItem).min(1).max(20), notes: z.string().trim().max(1000).optional() }).strict(),
  response: prescriptionDto,
  handler: async ({ auth, params, body, req }) => {
    const e = await loadClinicianEncounter(auth, params.id);
    if (e.doctorId !== auth.userId || e.status !== 'WITH_DOCTOR') throw forbidden('You can prescribe only in your active consultation');
    const doctor = await prisma.doctorProfile.findUnique({ where: { userId: auth.userId } });
    if (doctor?.verificationStatus !== 'VERIFIED') throw forbidden('Your licence has not been verified');
    const rx = await prisma.prescription.create({
      data: { encounterId: e.id, doctorId: auth.userId, patientId: e.patientId, notes: body.notes, items: { create: body.items } },
      include: rxInclude,
    });
    await systemMessage(e.id, `A prescription with ${rx.items.length} item(s) has been issued. Find it under Prescriptions.`);
    await notify([e.patientId], { type: 'prescription.issued', title: 'New prescription', body: 'Your doctor issued a prescription.', data: { encounterId: e.id, prescriptionId: rx.id } });
    await audit(req, { action: 'prescription.issue', resourceType: 'prescription', resourceId: rx.id, patientId: e.patientId });
    return toRxDto(rx);
  },
});

defineRoute(clinicalRouter, M, {
  method: 'get',
  path: '/encounters/:id/prescriptions',
  summary: 'Prescriptions issued in a consultation',
  tags: ['Clinical'],
  permissions: ['prescriptions:read'],
  params: idParam,
  response: z.array(prescriptionDto),
  handler: async ({ auth, params }) => {
    const e = await loadAccessibleEncounter(auth, params.id);
    const rows = await prisma.prescription.findMany({ where: { encounterId: e.id }, include: rxInclude, orderBy: { issuedAt: 'desc' } });
    return rows.map(toRxDto);
  },
});

defineRoute(clinicalRouter, M, {
  method: 'get',
  path: '/prescriptions',
  summary: 'All your prescriptions (patients)',
  tags: ['Clinical'],
  permissions: ['prescriptions:read'],
  response: z.array(prescriptionDto),
  handler: async ({ auth }) => {
    const rows = await prisma.prescription.findMany({
      where: auth.role === 'PATIENT' ? { patientId: auth.userId } : { doctorId: auth.userId },
      include: rxInclude,
      orderBy: { issuedAt: 'desc' },
      take: 100,
    });
    return rows.map(toRxDto);
  },
});

defineRoute(clinicalRouter, M, {
  method: 'get',
  path: '/prescriptions/:id/pdf',
  summary: 'Download a prescription as PDF',
  tags: ['Clinical'],
  permissions: ['prescriptions:read'],
  params: idParam,
  handler: async ({ auth, params, req, res }) => {
    const rx = await prisma.prescription.findUnique({
      where: { id: params.id },
      include: { items: true, doctor: { include: { doctorProfile: true } }, patient: true, encounter: { include: { hospital: true } } },
    });
    if (!rx || !(await loadAccessibleEncounter(auth, rx.encounterId).catch(() => null))) throw notFound('Prescription');
    const pdf = await renderPrescriptionPdf(rx, rx.encounter.hospital?.name ?? null);
    await audit(req, { action: 'prescription.download', resourceType: 'prescription', resourceId: rx.id, patientId: rx.patientId });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="prescription-${rx.id.slice(0, 8)}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(pdf);
  },
});

defineRoute(clinicalRouter, M, {
  method: 'post',
  path: '/prescriptions/:id/revoke',
  summary: 'Revoke a prescription you issued',
  tags: ['Clinical'],
  permissions: ['prescriptions:issue'],
  params: idParam,
  response: okResponse,
  handler: async ({ auth, params, req }) => {
    const r = await prisma.prescription.updateMany({ where: { id: params.id, doctorId: auth.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    if (!r.count) throw notFound('Prescription');
    await audit(req, { action: 'prescription.revoke', resourceType: 'prescription', resourceId: params.id });
    return { ok: true as const };
  },
});

// ─── Calls (LiveKit) ───────────────────────────────────────────────────────

const callTokenDto = z.object({ callId: z.string(), roomName: z.string(), type: z.enum(['AUDIO', 'VIDEO']), url: z.string(), token: z.string() });

defineRoute(clinicalRouter, M, {
  method: 'post',
  path: '/encounters/:id/calls',
  summary: 'Start a voice or video call in an active consultation; rings the other participant',
  tags: ['Calls'],
  permissions: ['calls:start'],
  params: idParam,
  body: z.object({ type: z.enum(['AUDIO', 'VIDEO']) }).strict(),
  status: 201,
  response: callTokenDto,
  handler: async ({ auth, params, body, req }) => {
    const e = await loadAccessibleEncounter(auth, params.id);
    if (!isEncounterParticipant(auth, e) || !e.doctorId) throw forbidden();
    if (e.status !== 'WITH_DOCTOR') throw badRequest('Calls are available once the doctor has joined');
    const me = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
    const call = await prisma.call.create({ data: { encounterId: e.id, roomName: `enc_${e.id}_${randomUUID().slice(0, 8)}`, type: body.type, startedById: auth.userId } });
    const creds = await createCallToken(call.roomName, auth.userId, me.role === 'DOCTOR' ? `Dr ${me.firstName} ${me.lastName}` : me.firstName);
    const otherId = e.patientId === auth.userId ? e.doctorId : e.patientId;
    const ring = { callId: call.id, encounterId: e.id, type: body.type, from: { id: me.id, name: me.role === 'DOCTOR' ? `Dr ${me.lastName}` : me.firstName } };
    emitToUser(otherId, 'call:incoming', ring);
    await notify([otherId], { type: 'call.incoming', title: `Incoming ${body.type === 'VIDEO' ? 'video' : 'voice'} call`, body: 'Tap to answer in SmartDoc.', data: { callId: call.id, encounterId: e.id, callType: body.type } }, { urgent: true });
    await audit(req, { action: 'call.start', resourceType: 'call', resourceId: call.id, patientId: e.patientId, metadata: { type: body.type } });
    return { callId: call.id, roomName: call.roomName, type: call.type, ...creds };
  },
});

defineRoute(clinicalRouter, M, {
  method: 'post',
  path: '/calls/:id/join',
  summary: 'Answer / rejoin a call',
  tags: ['Calls'],
  permissions: ['calls:join'],
  params: idParam,
  response: callTokenDto,
  handler: async ({ auth, params, req }) => {
    const call = await prisma.call.findUnique({ where: { id: params.id }, include: { encounter: true } });
    if (!call || !isEncounterParticipant(auth, call.encounter)) throw notFound('Call');
    if (call.endedAt) throw badRequest('This call has ended');
    const me = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
    if (!call.answeredAt && call.startedById !== auth.userId) await prisma.call.update({ where: { id: call.id }, data: { answeredAt: new Date() } });
    const creds = await createCallToken(call.roomName, auth.userId, me.role === 'DOCTOR' ? `Dr ${me.firstName} ${me.lastName}` : me.firstName);
    await audit(req, { action: 'call.join', resourceType: 'call', resourceId: call.id, patientId: call.encounter.patientId });
    return { callId: call.id, roomName: call.roomName, type: call.type, ...creds };
  },
});

defineRoute(clinicalRouter, M, {
  method: 'post',
  path: '/calls/:id/end',
  summary: 'End or decline a call',
  tags: ['Calls'],
  permissions: ['calls:join'],
  params: idParam,
  response: okResponse,
  handler: async ({ auth, params }) => {
    const call = await prisma.call.findUnique({ where: { id: params.id }, include: { encounter: true } });
    if (!call || !isEncounterParticipant(auth, call.encounter)) throw notFound('Call');
    if (!call.endedAt) {
      await prisma.call.update({ where: { id: call.id }, data: { endedAt: new Date() } });
      const mins = call.answeredAt ? Math.max(1, Math.round((Date.now() - call.answeredAt.getTime()) / 60_000)) : 0;
      await systemMessage(call.encounterId, call.answeredAt ? `${call.type === 'VIDEO' ? 'Video' : 'Voice'} call ended (${mins} min).` : `Missed ${call.type === 'VIDEO' ? 'video' : 'voice'} call.`);
    }
    for (const id of [call.encounter.patientId, call.encounter.doctorId].filter((x): x is string => !!x)) emitToUser(id, 'call:ended', { callId: call.id });
    return { ok: true as const };
  },
});

// ─── Patient records ───────────────────────────────────────────────────────
//
// A clinician may pull a patient's record only when there is a lawful basis, checked on every request:
//   TREATING_DOCTOR  — the (licence-verified) doctor is or was assigned to one of the patient's consultations
//   PENDING_CASE     — the doctor is eligible to take the patient's waiting case and is deciding
//   HOSPITAL_CONSENT — the patient gave the clinician's hospital FULL_RECORD consent (and hasn't withdrawn it)
// The basis is returned to the UI and written to the audit log; the patient sees every access.

const BASIS_LABEL = {
  SELF: 'Your own record',
  TREATING_DOCTOR: 'You are this patient’s doctor',
  CARE_TEAM: 'The patient is under your hospital’s care',
  PENDING_CASE: 'This patient is waiting for a doctor and you can take the case',
  HOSPITAL_CONSENT: 'The patient shared their full record with your hospital',
} as const;
const basisEnum = z.enum(['SELF', 'TREATING_DOCTOR', 'CARE_TEAM', 'PENDING_CASE', 'HOSPITAL_CONSENT']);

defineRoute(clinicalRouter, M, {
  method: 'get',
  path: '/patients',
  summary: 'My patients: everyone you have treated, plus patients who shared their full record with your hospital',
  tags: ['Clinical'],
  permissions: ['patients:read'],
  query: z.object({ q: z.string().trim().max(100).optional() }),
  response: z.array(
    z.object({
      id: z.string(),
      firstName: z.string(),
      lastName: z.string(),
      ageYears: z.number().nullable(),
      sex: z.string().nullable(),
      basis: basisEnum,
      lastSeenAt: z.string().nullable(),
      lastTriageLevel: triageLevelEnum.nullable(),
      consultations: z.number(),
    }),
  ),
  handler: async ({ auth, query, req }) => {
    if (auth.role === 'DOCTOR') {
      const doctor = await prisma.doctorProfile.findUnique({ where: { userId: auth.userId } });
      if (doctor?.verificationStatus !== 'VERIFIED') return [];
    }
    const hospitals = await activeHospitalIds(auth.userId);
    const scope = auth.role === 'DOCTOR' ? await doctorHospitals(auth.userId) : { active: [], left: [] };
    if (auth.role === 'DOCTOR' && !scope.active.length) return []; // no hospital, no patients
    const myHospitals = scope.active;
    const leftHospital = (id: string | null) => !!id && scope.left.includes(id);
    const windowStart = new Date(Date.now() - env.CARE_ACCESS_DAYS * 86400_000);
    const live = { OR: [{ status: { not: 'CLOSED' as const } }, { closedAt: { gte: windowStart } }] };
    const nameFilter = query.q
      ? { OR: [{ firstName: { contains: query.q, mode: 'insensitive' as const } }, { lastName: { contains: query.q, mode: 'insensitive' as const } }] }
      : {};
    const patients = await prisma.user.findMany({
      where: {
        role: 'PATIENT',
        status: { not: 'DEACTIVATED' },
        AND: [
          nameFilter,
          {
            OR: [
              ...(auth.role === 'DOCTOR'
                ? [{ patientEncounters: { some: { doctorId: auth.userId, AND: [live, scope.left.length ? { OR: [{ hospitalId: null }, { hospitalId: { notIn: scope.left } }] } : {}] } } }]
                : []),
              ...(myHospitals.length ? [{ patientEncounters: { some: { hospitalId: { in: myHospitals }, ...live } } }] : []),
              ...(hospitals.length ? [{ consentsGiven: { some: { hospitalId: { in: hospitals }, scope: 'FULL_RECORD' as const, revokedAt: null } } }] : []),
            ],
          },
        ],
      },
      include: {
        patientProfile: { select: { dateOfBirth: true, sex: true } },
        patientEncounters: { orderBy: { createdAt: 'desc' }, select: { doctorId: true, hospitalId: true, status: true, closedAt: true, createdAt: true, triageLevel: true } },
        consentsGiven: { where: { hospitalId: { in: hospitals }, scope: 'FULL_RECORD', revokedAt: null }, select: { id: true } },
      },
      take: 200,
    });
    await audit(req, { action: 'patients.list', resourceType: 'patient', metadata: { count: patients.length, q: query.q ?? null } });
    return patients
      .map((p) => {
        const isLive = (e: { status: string; closedAt: Date | null }) => e.status !== 'CLOSED' || (!!e.closedAt && e.closedAt >= windowStart);
        const mine = p.patientEncounters.filter((e) => e.doctorId === auth.userId && !leftHospital(e.hospitalId));
        const basis = mine.some(isLive)
          ? ('TREATING_DOCTOR' as const)
          : p.patientEncounters.some((e) => isLive(e) && !!e.hospitalId && myHospitals.includes(e.hospitalId))
            ? ('CARE_TEAM' as const)
            : ('HOSPITAL_CONSENT' as const);
        const last = (mine[0] ?? p.patientEncounters[0]) || null;
        const dob = p.patientProfile?.dateOfBirth;
        return {
          id: p.id,
          firstName: p.firstName,
          lastName: p.lastName,
          ageYears: dob ? Math.floor((Date.now() - dob.getTime()) / (365.25 * 86400_000)) : null,
          sex: p.patientProfile?.sex ?? null,
          basis,
          lastSeenAt: last?.createdAt.toISOString() ?? null,
          lastTriageLevel: last?.triageLevel ?? null,
          consultations: p.patientEncounters.length,
        };
      })
      .sort((a, b) => (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''));
  },
});

defineRoute(clinicalRouter, M, {
  method: 'get',
  path: '/patients/:id',
  summary: "Pull a patient's full record: profile, history, consultations with handover notes and triage, prescriptions and appointments",
  tags: ['Clinical'],
  permissions: ['patients:read'],
  params: idParam,
  response: z.object({
    patient: personDto,
    basis: basisEnum,
    basisLabel: z.string(),
    /** When this access ends on its own (care window); null = ongoing consultation or patient consent */
    accessUntil: z.string().nullable(),
    profile: patientProfileDto.nullable(),
    encounters: z.array(
      encounterSummaryDto.extend({
        summary: clinicalSummary.nullable(),
        summaryApproved: z.boolean(),
        triage: z.array(triageDto),
      }),
    ),
    prescriptions: z.array(prescriptionDto),
    appointments: z.array(z.object({ id: z.string(), startsAt: z.string(), status: z.string(), doctorName: z.string(), reason: z.string().nullable() })),
  }),
  handler: async ({ auth, params, req }) => {
    const access = await patientAccess(auth, params.id);
    if (!access) throw notFound('Patient');
    const { basis } = access;
    const user = await prisma.user.findFirst({ where: { id: params.id, role: 'PATIENT' }, include: { patientProfile: { include: profileInclude } } });
    if (!user) throw notFound('Patient');
    const [encounters, prescriptions, appointments] = await Promise.all([
      prisma.encounter.findMany({
        where: { patientId: params.id },
        include: { ...encounterPeopleInclude, summaries: { orderBy: { createdAt: 'desc' }, take: 1 }, triages: { orderBy: { createdAt: 'asc' } } },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      prisma.prescription.findMany({ where: { patientId: params.id }, include: rxInclude, orderBy: { issuedAt: 'desc' }, take: 50 }),
      prisma.appointment.findMany({ where: { patientId: params.id }, include: { doctor: { select: { firstName: true, lastName: true } } }, orderBy: { startsAt: 'desc' }, take: 20 }),
    ]);
    await audit(req, { action: 'patient.record.read', resourceType: 'patient', resourceId: params.id, patientId: params.id, metadata: { basis, accessUntil: access.until?.toISOString() ?? null } });
    return {
      patient: toPersonDto(user),
      basis,
      basisLabel: BASIS_LABEL[basis],
      accessUntil: access.until?.toISOString() ?? null,
      profile: user.patientProfile ? toPatientProfileDto(user.patientProfile) : null,
      encounters: encounters.map((e) => ({
        ...toEncounterSummary(e),
        summary: e.summaries[0] ? decryptJson<ClinicalSummaryContent>(e.summaries[0].contentEnc) : null,
        summaryApproved: !!e.summaries[0]?.approvedAt,
        triage: e.triages.map(toTriageDto),
      })),
      prescriptions: prescriptions.map(toRxDto),
      appointments: appointments.map((a) => ({ id: a.id, startsAt: a.startsAt.toISOString(), status: a.status, doctorName: `Dr ${a.doctor.firstName} ${a.doctor.lastName}`, reason: a.reason })),
    };
  },
});
