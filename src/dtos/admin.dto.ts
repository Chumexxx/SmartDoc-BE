import { z } from 'zod';
import type { User } from '@prisma/client';
import { roleEnum } from './users.dto.js';
import { registryMatchDto } from './facility-registry.dto.js';

const idParam = z.object({ id: z.uuid() });
const ok = z.object({ ok: z.literal(true) });
const reasonBody = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
const statusEnum = z.enum(['PENDING', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED']);
const page = { page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) };

export const adminUserDto = z.object({
  id: z.string(),
  email: z.string().nullable(),
  firstName: z.string(),
  lastName: z.string(),
  role: roleEnum,
  status: statusEnum,
  mfaEnabled: z.boolean(),
  lastLoginAt: z.string().nullable(),
  createdAt: z.string(),
});
export const toAdminUserDto = (u: User) => ({
  id: u.id,
  email: u.email,
  firstName: u.firstName,
  lastName: u.lastName,
  role: u.role,
  status: u.status,
  mfaEnabled: !!u.mfaEnabledAt,
  lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
  createdAt: u.createdAt.toISOString(),
});

export const noteDto = z.object({ id: z.string(), body: z.string(), author: z.string(), createdAt: z.string() });
export const toNoteDto = (n: { id: string; body: string; createdAt: Date; author: { firstName: string; lastName: string } }) => ({
  id: n.id,
  body: n.body,
  author: `${n.author.firstName} ${n.author.lastName}`,
  createdAt: n.createdAt.toISOString(),
});

export const adminHospitalDto = z.object({
  id: z.string(),
  name: z.string(),
  registrationNumber: z.string(),
  email: z.string().nullable(),
  state: z.string().nullable(),
  verificationStatus: z.enum(['PENDING', 'VERIFIED', 'REJECTED']),
  documentIds: z.array(z.string()),
  createdAt: z.string(),
  /** The national registry record this hospital registered as (null for accounts created before the registry check). */
  registry: registryMatchDto,
});

// ─── Contracts ─────────────────────────────────────────────────────────────

export const statsContract = {
  response: z.object({
    users: z.record(z.string(), z.number()),
    hospitals: z.object({ verified: z.number(), pending: z.number() }),
    doctorsPendingVerification: z.number(),
    encountersLast24h: z.number(),
    openHandoffs: z.number(),
    overdueHandoffs: z.number(),
  }),
};
export const searchUsers = {
  query: z.object({ ...page, q: z.string().trim().max(100).optional(), role: roleEnum.optional(), status: statusEnum.optional() }),
  response: z.object({ items: z.array(adminUserDto), total: z.number() }),
};
export const setUserStatus = { params: idParam, body: z.object({ status: z.enum(['ACTIVE', 'SUSPENDED']), reason: z.string().trim().min(3).max(500) }).strict(), response: ok };
export const resetUserMfa = { params: idParam, body: reasonBody, response: ok };
export const deleteUser = { params: idParam, body: z.object({ reason: z.string().trim().min(3).max(500), closeHospitals: z.boolean().default(false) }).strict(), response: ok };
export const promoteUser = { params: idParam, body: reasonBody, response: ok };
export const demoteUser = { params: idParam, body: reasonBody, response: ok };
export const listHospitals = { query: z.object({ ...page, status: z.enum(['PENDING', 'VERIFIED', 'REJECTED']).default('PENDING') }), response: z.array(adminHospitalDto) };
export const verifyHospital = { params: idParam, body: z.object({ decision: z.enum(['VERIFIED', 'REJECTED']), note: z.string().trim().max(500).optional() }).strict(), response: ok };
export const pendingDoctors = {
  response: z.array(z.object({ userId: z.string(), firstName: z.string(), lastName: z.string(), email: z.string().nullable(), mdcnLicenseNumber: z.string(), specialty: z.string().nullable(), hospitals: z.array(z.string()) })),
};
export const verifyDoctorLicence = { params: idParam, body: z.object({ decision: z.enum(['VERIFIED', 'REJECTED']), note: z.string().trim().max(500).optional() }).strict(), response: ok };
export const userDetail = {
  params: idParam,
  response: adminUserDto.extend({
    phone: z.string().nullable(),
    emailVerified: z.boolean(),
    doctor: z.object({ mdcnLicenseNumber: z.string(), specialty: z.string().nullable(), verificationStatus: z.enum(['PENDING', 'VERIFIED', 'REJECTED']), onDuty: z.boolean() }).nullable(),
    memberships: z.array(z.object({ hospitalId: z.string(), hospital: z.string(), role: z.enum(['ADMIN', 'DOCTOR']), active: z.boolean() })),
    counts: z.object({ consultationsAsPatient: z.number(), consultationsAsDoctor: z.number(), prescriptionsIssued: z.number(), payments: z.number() }),
    sessions: z.array(z.object({ id: z.string(), userAgent: z.string().nullable(), ip: z.string().nullable(), startedAt: z.string(), expiresAt: z.string() })),
    recentActivity: z.array(z.object({ id: z.string(), action: z.string(), resourceType: z.string().nullable(), ip: z.string().nullable(), at: z.string() })),
    notes: z.array(noteDto),
  }),
};
export const addUserNote = { params: idParam, body: z.object({ body: z.string().trim().min(3).max(2000) }).strict(), response: noteDto };
export const signOutUser = { params: idParam, body: reasonBody, response: z.object({ ok: z.literal(true), sessionsEnded: z.number() }) };
export const closeHospitalByAdmin = { params: idParam, body: reasonBody, response: z.object({ ok: z.literal(true), doctorsRemoved: z.number(), adminAccountsClosed: z.number(), requeued: z.number() }) };

// ─── Mappers (database rows → response DTOs) ───────────────────────────────

type RegistryRecord = { facilityCode: string; name: string; state: string; lga: string | null; ownership: string | null; facilityLevel: string | null; operationalStatus: string | null; registrationStatus: string | null; phone: string | null; email: string | null; source: string };
export const toAdminHospital = (h: { id: string; name: string; registrationNumber: string; email: string; state: string | null; verificationStatus: 'PENDING' | 'VERIFIED' | 'REJECTED'; createdAt: Date; documents: { id: string }[]; registryEntry: RegistryRecord | null }) => ({
  id: h.id,
  name: h.name,
  registrationNumber: h.registrationNumber,
  email: h.email,
  state: h.state,
  verificationStatus: h.verificationStatus,
  documentIds: h.documents.map((d) => d.id),
  createdAt: h.createdAt.toISOString(),
  registry: h.registryEntry
    ? { facilityCode: h.registryEntry.facilityCode, name: h.registryEntry.name, state: h.registryEntry.state, lga: h.registryEntry.lga, ownership: h.registryEntry.ownership, facilityLevel: h.registryEntry.facilityLevel, operationalStatus: h.registryEntry.operationalStatus, registrationStatus: h.registryEntry.registrationStatus, phone: h.registryEntry.phone, email: h.registryEntry.email, source: h.registryEntry.source }
    : null,
});

export const toPendingDoctor = (d: { userId: string; mdcnLicenseNumber: string; specialty: string | null; user: { firstName: string; lastName: string; email: string | null; memberships: { hospital: { name: string } }[] } }) => ({
  userId: d.userId,
  firstName: d.user.firstName,
  lastName: d.user.lastName,
  email: d.user.email,
  mdcnLicenseNumber: d.mdcnLicenseNumber,
  specialty: d.specialty,
  hospitals: d.user.memberships.map((m) => m.hospital.name),
});

// ─── User 360 ────────────────────────────────────────────────────────────
const countBy = z.record(z.string(), z.number());
const auditRow = z.object({ id: z.string(), action: z.string(), resourceType: z.string(), resourceId: z.string().nullable(), ip: z.string().nullable(), at: z.string(), actor: z.object({ id: z.string(), name: z.string(), role: z.string() }).nullable() });
export const userOverview = {
  params: idParam,
  response: z.object({
    signIn: z.object({
      password: z.boolean(),
      google: z.boolean(),
      apple: z.boolean(),
      phoneVerified: z.boolean(),
      emailVerified: z.boolean(),
      twoStep: z.boolean(),
      failedAttempts: z.number(),
      lockedUntil: z.string().nullable(),
      whatsapp: z.object({ optedInAt: z.string().nullable(), optedOutAt: z.string().nullable(), lastMessageAt: z.string().nullable() }),
    }),
    patient: z.object({
      consultationsByStatus: countBy,
      consultationsByChannel: countBy,
      prescriptions: z.number(),
      consents: z.array(z.object({ hospital: z.string(), scope: z.string(), grantedAt: z.string(), revokedAt: z.string().nullable() })),
    }),
    doctor: z.object({ casesByStatus: countBy, prescriptionsIssued: z.number() }),
    followUps: countBy,
    payments: z.object({ byStatus: countBy, paidKobo: z.number() }),
    lastConsultationAt: z.string().nullable(),
    support: z.object({ open: z.number(), recent: z.array(z.object({ id: z.string(), reference: z.string(), subject: z.string(), status: z.string(), priority: z.string(), createdAt: z.string() })) }),
    audit: z.object({ by: z.array(auditRow), about: z.array(auditRow) }),
  }),
};
