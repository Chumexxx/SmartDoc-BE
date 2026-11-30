import type { EncounterStatus, Prisma, TriageLevel } from '@prisma/client';
import { badRequest, notFound } from '../../core/errors/app-error.js';
import { assertHospitalRole } from '../../core/access/policies.js';
import type { AuthContext } from '../../middleware/auth.middleware.js';
import { verifyPassword } from '../auth/password.service.js';
import { verifySecondFactor } from '../auth/mfa.service.js';
import { queryAudit } from '../audit/audit.service.js';
import { DOC_TYPES, ROSTER_TYPES, putObject, sniffType } from '../files/storage.service.js';
import { closeHospital } from '../users/account-deletion.service.js';
import { createInvite, parseRoster, type InviteInput } from './invite.service.js';
import { endMembership } from './membership.service.js';
import { hospitalsRepository as repo } from './hospitals.repository.js';

/** Everything below is for a hospital's administrators: each call first checks the caller administers that hospital. */
const asAdmin = (auth: AuthContext, hospitalId: string) => assertHospitalRole(auth, hospitalId, ['ADMIN']);

export const hospitalsService = {
  search: (q: { page: number; pageSize: number; q?: string; state?: string }) => repo.searchVerified(q),

  async get(auth: AuthContext, hospitalId: string) {
    await asAdmin(auth, hospitalId);
    return repo.findById(hospitalId);
  },

  async update(auth: AuthContext, hospitalId: string, data: Prisma.HospitalUpdateInput) {
    await asAdmin(auth, hospitalId);
    return repo.update(hospitalId, data);
  },

  async uploadDocument(auth: AuthContext, hospitalId: string, file: Express.Multer.File | undefined) {
    await asAdmin(auth, hospitalId);
    if (!file) throw badRequest('Attach a file');
    const mimeType = await sniffType(file, DOC_TYPES);
    return repo.addDocument({ ownerId: auth.userId, hospitalId, storageKey: await putObject(file.buffer), mimeType, sizeBytes: file.size });
  },

  async members(auth: AuthContext, hospitalId: string, filter: { role?: 'ADMIN' | 'DOCTOR'; status: 'active' | 'former' | 'all' }) {
    await asAdmin(auth, hospitalId);
    const rows = await repo.members(hospitalId, filter);
    const open = await repo.openConsultationsByDoctor(hospitalId, rows.map((r) => r.userId));
    return rows.map((m) => ({ ...m, openConsultations: open.find((o) => o.doctorId === m.userId)?._count ?? 0 }));
  },

  async revoke(auth: AuthContext, hospitalId: string, userId: string, reason: string) {
    await asAdmin(auth, hospitalId);
    if (userId === auth.userId) throw badRequest('You cannot remove yourself. Ask another administrator, or contact SmartDoc support.');
    return endMembership({ hospitalId, userId, by: 'HOSPITAL', actorId: auth.userId, reason });
  },

  async verifyDoctor(auth: AuthContext, hospitalId: string, userId: string, decision: 'VERIFIED' | 'REJECTED') {
    await asAdmin(auth, hospitalId);
    const m = await repo.membership(userId, hospitalId);
    if (!m || m.role !== 'DOCTOR' || !m.active) throw notFound('Doctor');
    await repo.setDoctorVerification(userId, decision, auth.userId);
  },

  async invites(auth: AuthContext, hospitalId: string) {
    await asAdmin(auth, hospitalId);
    const now = new Date();
    return (await repo.invites(hospitalId)).map((i) => ({
      ...i,
      status: i.acceptedAt ? ('ACCEPTED' as const) : i.revokedAt ? ('REVOKED' as const) : i.expiresAt < now ? ('EXPIRED' as const) : ('PENDING' as const),
    }));
  },

  async invite(auth: AuthContext, hospitalId: string, input: InviteInput) {
    await asAdmin(auth, hospitalId);
    return (await createInvite(hospitalId, auth.userId, input)).invite;
  },

  /** Invite everyone on a CSV/Excel roster. Rows that can't be invited are reported, not fatal. */
  async importInvites(auth: AuthContext, hospitalId: string, file: Express.Multer.File | undefined) {
    await asAdmin(auth, hospitalId);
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
    return { invited, skipped };
  },

  async cancelInvite(auth: AuthContext, hospitalId: string, inviteId: string) {
    await asAdmin(auth, hospitalId);
    if (!(await repo.cancelInvite(hospitalId, inviteId)).count) throw notFound('Invitation');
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

  async encounters(auth: AuthContext, hospitalId: string, q: { page: number; pageSize: number; status?: EncounterStatus; triageLevel?: TriageLevel }) {
    await asAdmin(auth, hospitalId);
    return repo.consentedEncounters(hospitalId, q);
  },

  async patients(auth: AuthContext, hospitalId: string, q: { page: number; pageSize: number; q?: string }) {
    await asAdmin(auth, hospitalId);
    return repo.consentedPatients(hospitalId, q);
  },

  /** The hospital's audit trail: actions taken by its own members (current and former). */
  async audit(auth: AuthContext, hospitalId: string, filters: Parameters<typeof queryAudit>[0]) {
    await asAdmin(auth, hospitalId);
    return queryAudit(filters, await repo.memberIds(hospitalId));
  },

  /** Confirmed by the hospital's exact name, the administrator's password, and a code when two-step is on. */
  async confirmClose(auth: AuthContext, hospitalId: string, input: { confirmName: string; password: string; code?: string; recoveryCode?: string }) {
    await asAdmin(auth, hospitalId);
    const [hospital, user] = await Promise.all([repo.findById(hospitalId), repo.findUser(auth.userId)]);
    if (input.confirmName.toLowerCase() !== hospital.name.toLowerCase()) throw badRequest('Type the hospital’s name exactly to confirm');
    if (!(await verifyPassword(user.passwordHash, input.password))) throw badRequest('Your password is incorrect');
    if (user.mfaEnabledAt && !(await verifySecondFactor(user, input))) throw badRequest('Enter a current authenticator code or a recovery code');
    return hospital;
  },
  close: (actorId: string, hospitalId: string, reason: string | null) => closeHospital(hospitalId, actorId, 'HOSPITAL', reason),
};
