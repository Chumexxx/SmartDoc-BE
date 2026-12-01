import type { EncounterStatus, Prisma, TriageLevel } from '@prisma/client';
import { badRequest, forbidden, notFound } from '../errors/app-error.js';
import { assertHospitalRole } from '../security/policies.js';
import type { AuthContext } from '../middleware/auth.middleware.js';
import { verifyPassword } from './password.service.js';
import { verifySecondFactor } from './mfa.service.js';
import { audit, queryAudit } from './audit.service.js';
import type { RequestMeta } from '../models/request.model.js';
import { toHospitalCard, toHospitalDetail } from '../dtos/hospitals.dto.js';
import { toEncounterSummary } from '../dtos/encounters.dto.js';
import { ageFrom } from '../dtos/patients.dto.js';
import { DOC_TYPES, ROSTER_TYPES, putObject, sniffType } from '../integrations/storage.js';
import { closeHospital } from './account-deletion.service.js';
import { createInvite, parseRoster } from './invites.service.js';
import type { InviteInput } from '../dtos/hospitals.dto.js';
import { endMembership } from './memberships.service.js';
import { hospitalsRepository as repo } from '../repositories/hospitals.repository.js';

/** Everything below is for a hospital's administrators: each call first checks the caller administers that hospital. */
const asAdmin = (auth: AuthContext, hospitalId: string) => assertHospitalRole(auth, hospitalId, ['ADMIN']);

/** Doctors can only be brought onto SmartDoc by a hospital SmartDoc has verified. */
async function assertVerified(hospitalId: string) {
  const h = await repo.findById(hospitalId);
  if (h.verificationStatus !== 'VERIFIED') throw forbidden('Your hospital must be verified by SmartDoc before you can invite doctors. We review registrations within 48 hours.');
}

export const hospitalsService = {
  search: async (q: { page: number; pageSize: number; q?: string; state?: string }) => (await repo.searchVerified(q)).map(toHospitalCard),

  async get(auth: AuthContext, hospitalId: string) {
    await asAdmin(auth, hospitalId);
    return toHospitalDetail(await repo.findById(hospitalId));
  },

  async update(auth: AuthContext, meta: RequestMeta, hospitalId: string, data: Prisma.HospitalUpdateInput) {
    await asAdmin(auth, hospitalId);
    const h = await repo.update(hospitalId, data);
    await audit(meta, { action: 'hospital.update', resourceType: 'hospital', resourceId: h.id, metadata: { fields: Object.keys(data) } });
    return toHospitalDetail(h);
  },

  async uploadDocument(auth: AuthContext, meta: RequestMeta, hospitalId: string, file: Express.Multer.File | undefined) {
    await asAdmin(auth, hospitalId);
    if (!file) throw badRequest('Attach a file');
    const mimeType = await sniffType(file, DOC_TYPES);
    const a = await repo.addDocument({ ownerId: auth.userId, hospitalId, storageKey: await putObject(file.buffer), mimeType, sizeBytes: file.size });
    await audit(meta, { action: 'hospital.document.upload', resourceType: 'attachment', resourceId: a.id });
    return { id: a.id };
  },

  async members(auth: AuthContext, hospitalId: string, filter: { role?: 'ADMIN' | 'DOCTOR'; status: 'active' | 'former' | 'all' }) {
    await asAdmin(auth, hospitalId);
    const rows = await repo.members(hospitalId, filter);
    const open = await repo.openConsultationsByDoctor(hospitalId, rows.map((r) => r.userId));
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
        ? { mdcnLicenseNumber: m.user.doctorProfile.mdcnLicenseNumber, specialty: m.user.doctorProfile.specialty, verificationStatus: m.user.doctorProfile.verificationStatus, onDuty: m.user.doctorProfile.onDuty }
        : null,
    }));
  },

  /** Remove a doctor or co-administrator. Their open consultations here go back to the queue. */
  async revoke(auth: AuthContext, meta: RequestMeta, hospitalId: string, userId: string, reason: string) {
    await asAdmin(auth, hospitalId);
    if (userId === auth.userId) throw badRequest('You cannot remove yourself. Ask another administrator, or contact SmartDoc support.');
    const r = await endMembership({ hospitalId, userId, by: 'HOSPITAL', actorId: auth.userId, reason });
    await audit(meta, { action: 'hospital.member.revoke', resourceType: 'user', resourceId: userId, metadata: { hospitalId, role: r.role, reason, requeued: r.requeued } });
    return { ok: true as const, requeued: r.requeued };
  },

  async verifyDoctor(auth: AuthContext, meta: RequestMeta, hospitalId: string, userId: string, { decision, note }: { decision: 'VERIFIED' | 'REJECTED'; note?: string }) {
    await asAdmin(auth, hospitalId);
    const m = await repo.membership(userId, hospitalId);
    if (!m || m.role !== 'DOCTOR' || !m.active) throw notFound('Doctor');
    await repo.setDoctorVerification(userId, decision, auth.userId);
    await audit(meta, { action: 'doctor.verification', resourceType: 'doctor', resourceId: userId, metadata: { decision, note } });
    return { ok: true as const };
  },

  async invites(auth: AuthContext, hospitalId: string) {
    await asAdmin(auth, hospitalId);
    const now = new Date();
    // Explicit fields only: the invite row also holds the token hash, which must never leave the server.
    return (await repo.invites(hospitalId)).map((i) => ({
      id: i.id,
      email: i.email,
      firstName: i.firstName,
      lastName: i.lastName,
      role: i.role,
      status: i.acceptedAt ? ('ACCEPTED' as const) : i.revokedAt ? ('REVOKED' as const) : i.expiresAt < now ? ('EXPIRED' as const) : ('PENDING' as const),
      createdAt: i.createdAt.toISOString(),
    }));
  },

  async invite(auth: AuthContext, meta: RequestMeta, hospitalId: string, input: InviteInput) {
    await asAdmin(auth, hospitalId);
    await assertVerified(hospitalId);
    const { invite } = await createInvite(hospitalId, auth.userId, input);
    await audit(meta, { action: 'invite.create', resourceType: 'invite', resourceId: invite.id, metadata: { role: input.role } });
    return { id: invite.id };
  },

  /** Invite everyone on a CSV/Excel roster. Rows that can't be invited are reported, not fatal. */
  async importInvites(auth: AuthContext, meta: RequestMeta, hospitalId: string, file: Express.Multer.File | undefined) {
    await asAdmin(auth, hospitalId);
    await assertVerified(hospitalId);
    if (!file) throw badRequest('Attach a CSV or Excel file');
    const mime = await sniffType(file, [...ROSTER_TYPES, 'application/zip']);
    let parsed;
    try {
      parsed = parseRoster(file.buffer, mime === 'application/zip' ? ROSTER_TYPES[1]! : mime);
    } catch (e) {
      throw badRequest(e instanceof Error ? e.message : 'Could not read this file');
    }
    const skipped = [...parsed.errors];
    let invited = 0;
    for (const [i, row] of parsed.rows.entries()) {
      try {
        await createInvite(hospitalId, auth.userId, row); // existing doctors are invited to join with their account
        invited++;
      } catch (e) {
        skipped.push({ row: i + 2, message: e instanceof Error ? e.message : 'Could not invite' });
      }
    }
    await audit(meta, { action: 'invite.import', resourceType: 'hospital', resourceId: hospitalId, metadata: { invited, skipped: skipped.length } });
    return { invited, skipped };
  },

  async cancelInvite(auth: AuthContext, meta: RequestMeta, hospitalId: string, inviteId: string) {
    await asAdmin(auth, hospitalId);
    if (!(await repo.cancelInvite(hospitalId, inviteId)).count) throw notFound('Invitation');
    await audit(meta, { action: 'invite.revoke', resourceType: 'invite', resourceId: inviteId });
  },

  async dashboard(auth: AuthContext, hospitalId: string) {
    await asAdmin(auth, hospitalId);
    const d = await repo.dashboard(hospitalId);
    const activeByTriage = { RED: 0, ORANGE: 0, YELLOW: 0, GREEN: 0 };
    for (const g of d.grouped) if (g.triageLevel) activeByTriage[g.triageLevel] = g._count;
    return {
      activeByTriage,
      waitingForDoctor: d.waiting,
      slaBreaches: d.breaches,
      doctorsOnDuty: d.doctors.filter((m) => m.user.doctorProfile?.onDuty).length,
      doctorsTotal: d.doctors.length,
      doctorsPendingVerification: d.doctors.filter((m) => m.user.doctorProfile?.verificationStatus === 'PENDING').length,
      consentedPatients: d.consented,
      appointmentsToday: d.apptsToday,
      closedLast7Days: d.closed,
    };
  },

  async encounters(auth: AuthContext, meta: RequestMeta, hospitalId: string, q: { page: number; pageSize: number; status?: EncounterStatus; triageLevel?: TriageLevel }) {
    await asAdmin(auth, hospitalId);
    const rows = await repo.consentedEncounters(hospitalId, q);
    await audit(meta, { action: 'hospital.encounters.list', resourceType: 'hospital', resourceId: hospitalId, metadata: { count: rows.length } });
    return rows.map(toEncounterSummary);
  },

  async patients(auth: AuthContext, meta: RequestMeta, hospitalId: string, q: { page: number; pageSize: number; q?: string }) {
    await asAdmin(auth, hospitalId);
    const consents = await repo.consentedPatients(hospitalId, q);
    await audit(meta, { action: 'hospital.patients.list', resourceType: 'hospital', resourceId: hospitalId, metadata: { count: consents.length } });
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

  /** The hospital's audit trail: actions taken by its own members (current and former). */
  async audit(auth: AuthContext, meta: RequestMeta, hospitalId: string, filters: Parameters<typeof queryAudit>[0]) {
    await asAdmin(auth, hospitalId);
    const result = await queryAudit(filters, await repo.memberIds(hospitalId));
    await audit(meta, { action: 'hospital.audit.read', resourceType: 'hospital', resourceId: hospitalId });
    return result;
  },

  /** Confirmed by the hospital's exact name, the administrator's password, and a code when two-step is on. */
  async close(auth: AuthContext, meta: RequestMeta, hospitalId: string, input: { confirmName: string; password: string; code?: string; recoveryCode?: string; reason?: string }) {
    await asAdmin(auth, hospitalId);
    const [hospital, user] = await Promise.all([repo.findById(hospitalId), repo.findUser(auth.userId)]);
    if (input.confirmName.toLowerCase() !== hospital.name.toLowerCase()) throw badRequest('Type the hospital’s name exactly to confirm');
    if (!(await verifyPassword(user.passwordHash, input.password))) throw badRequest('Your password is incorrect');
    if (user.mfaEnabledAt && !(await verifySecondFactor(user, input))) throw badRequest('Enter a current authenticator code or a recovery code');
    // Audit before closing: closing may close this administrator's own account too.
    await audit(meta, { action: 'hospital.close', resourceType: 'hospital', resourceId: hospital.id, metadata: { reason: input.reason ?? null } });
    return { ok: true as const, ...(await closeHospital(hospital.id, auth.userId, 'HOSPITAL', input.reason ?? null)) };
  },
};
