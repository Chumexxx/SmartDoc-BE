import { z } from 'zod';
import type { Hospital } from '@prisma/client';
import { auditFilters, auditRowDto } from './audit.dto.js';
import { encounterStatusEnum, encounterSummaryDto, triageLevelEnum } from './encounters.dto.js';

const ok = z.object({ ok: z.literal(true) });
const page = { page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) };

/** One invitation (form or roster row). */
export const inviteInput = z.object({
  email: z.email().max(254).transform((v) => v.toLowerCase().trim()),
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
  role: z.enum(['ADMIN', 'DOCTOR']).default('DOCTOR'),
  specialty: z.string().trim().max(100).optional(),
});
export type InviteInput = z.output<typeof inviteInput>;

export const hospitalParam = z.object({ hospitalId: z.uuid() });

export const hospitalCardDto = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  specialties: z.array(z.string()),
  emergencyServices: z.boolean(),
  verified: z.boolean(),
});
export const hospitalDetailDto = hospitalCardDto.extend({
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
export const toHospitalCard = (h: Hospital) => ({ id: h.id, name: h.name, city: h.city, state: h.state, specialties: h.specialties, emergencyServices: h.emergencyServices, verified: h.verificationStatus === 'VERIFIED' });
export const toHospitalDetail = (h: Hospital) => ({
  ...toHospitalCard(h),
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

export const memberDto = z.object({
  userId: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  email: z.string().nullable(),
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
  doctor: z.object({ mdcnLicenseNumber: z.string(), specialty: z.string().nullable(), verificationStatus: z.enum(['PENDING', 'VERIFIED', 'REJECTED']), onDuty: z.boolean() }).nullable(),
});

export const inviteDto = z.object({
  id: z.string(),
  email: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  role: z.enum(['ADMIN', 'DOCTOR']),
  status: z.enum(['PENDING', 'ACCEPTED', 'EXPIRED', 'REVOKED']),
  createdAt: z.string(),
});

// ─── Contracts ─────────────────────────────────────────────────────────────

export const searchHospitals = { query: z.object({ ...page, q: z.string().trim().max(100).optional(), state: z.string().trim().max(100).optional() }), response: z.array(hospitalCardDto) };
export const getHospital = { params: hospitalParam, response: hospitalDetailDto };
export const updateHospital = {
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
  response: hospitalDetailDto,
};
export const uploadDocument = { params: hospitalParam, body: z.object({}), response: z.object({ id: z.string() }) };
export const listMembers = { params: hospitalParam, query: z.object({ role: z.enum(['ADMIN', 'DOCTOR']).optional(), status: z.enum(['active', 'former', 'all']).default('all') }), response: z.array(memberDto) };
export const revokeMember = { params: hospitalParam.extend({ userId: z.uuid() }), body: z.object({ reason: z.string().trim().min(3).max(500) }).strict(), response: z.object({ ok: z.literal(true), requeued: z.number() }) };
export const verifyDoctor = { params: hospitalParam.extend({ userId: z.uuid() }), body: z.object({ decision: z.enum(['VERIFIED', 'REJECTED']), note: z.string().trim().max(500).optional() }).strict(), response: ok };
export const listInvites = { params: hospitalParam, response: z.array(inviteDto) };
export const createInviteContract = { params: hospitalParam, body: inviteInput, response: z.object({ id: z.string() }) };
export const importInvites = { params: hospitalParam, body: z.object({}), response: z.object({ invited: z.number(), skipped: z.array(z.object({ row: z.number(), message: z.string() })) }) };
export const cancelInvite = { params: hospitalParam.extend({ inviteId: z.uuid() }) };
export const dashboardContract = {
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
};
export const hospitalEncounters = { params: hospitalParam, query: z.object({ ...page, status: encounterStatusEnum.optional(), triageLevel: triageLevelEnum.optional() }), response: z.array(encounterSummaryDto) };
export const hospitalPatients = {
  params: hospitalParam,
  query: z.object({ ...page, q: z.string().trim().max(100).optional() }),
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
};
export const hospitalAudit = { params: hospitalParam, query: auditFilters, response: z.object({ items: z.array(auditRowDto), total: z.number() }) };
export const closeHospitalContract = {
  params: hospitalParam,
  body: z.object({ confirmName: z.string().trim(), password: z.string().min(1), code: z.string().trim().optional(), recoveryCode: z.string().trim().optional(), reason: z.string().trim().max(500).optional() }).strict(),
  response: z.object({ ok: z.literal(true), doctorsRemoved: z.number(), adminAccountsClosed: z.number(), requeued: z.number() }),
};
