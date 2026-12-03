import type { User } from '@prisma/client';
import { badRequest, forbidden, notFound } from '../errors/app-error.js';
import { MFA_REQUIRED_ROLES } from '../security/permissions.js';
import type { AuthContext } from '../middleware/auth.middleware.js';
import type { RequestMeta } from '../models/request.model.js';
import type { BodyOf as Body, QueryOf as Query } from '../models/contract.model.js';
import { sendEmail } from '../integrations/email.js';
import { revokeAllForUser } from './token.service.js';
import { clearMfa } from './mfa.service.js';
import { audit } from './audit.service.js';
import { closeHospital, deleteOwnAccount } from './account-deletion.service.js';
import { adminRepository as repo } from '../repositories/admin.repository.js';
import {
  toAdminHospital,
  toAdminUserDto,
  toNoteDto,
  toPendingDoctor,
  type closeHospitalByAdmin,
  type deleteUser,
  type listHospitals,
  type searchUsers,
  type setUserStatus,
  type verifyDoctorLicence,
  type verifyHospital,
} from '../dtos/admin.dto.js';


/**
 * Who may act on whom:
 *  - nobody can suspend, delete, reset or sign out the super admin through the API (it is managed from the server CLI)
 *  - only the super admin can act on platform admins
 *  - nobody acts on themselves
 */
export function assertCanManage(actor: AuthContext, target: Pick<User, 'id' | 'role'>) {
  if (target.id === actor.userId) throw badRequest('You cannot do this to your own account');
  if (target.role === 'SUPER_ADMIN') throw forbidden('The super admin account cannot be changed from the admin console');
  if (target.role === 'ADMIN' && actor.role !== 'SUPER_ADMIN') throw forbidden('Only the super admin can manage administrators');
}

async function manageable(auth: AuthContext, id: string, opts: { allowDeactivated?: boolean } = {}) {
  const user = await repo.findUser(id);
  if (!user || (!opts.allowDeactivated && user.status === 'DEACTIVATED')) throw notFound('User');
  assertCanManage(auth, user);
  return user;
}

/**
 * Platform administration: accounts, verification, notes. Admins never get clinical access. Every change carries a
 * reason and is recorded in the audit trail.
 */
export const adminService = {
  async stats() {
    const s = await repo.stats();
    return {
      users: Object.fromEntries(s.byRole.map((r) => [r.role, r._count])),
      hospitals: { verified: s.verified, pending: s.pending },
      doctorsPendingVerification: s.docs,
      encountersLast24h: s.enc,
      openHandoffs: s.open,
      overdueHandoffs: s.overdue,
    };
  },

  async searchUsers(q: Query<typeof searchUsers>) {
    const [items, total] = await repo.searchUsers(q);
    return { total, items: items.map(toAdminUserDto) };
  },

  /** Suspending signs the person out everywhere and takes a doctor off duty. */
  async setStatus(auth: AuthContext, meta: RequestMeta, id: string, { status, reason }: Body<typeof setUserStatus>) {
    const user = await manageable(auth, id);
    await repo.setStatus(user.id, status);
    if (status === 'SUSPENDED') {
      await revokeAllForUser(user.id);
      await repo.takeOffDuty(user.id);
    }
    await audit(meta, { action: `admin.user.${status.toLowerCase()}`, resourceType: 'user', resourceId: user.id, metadata: { reason } });
    return { ok: true as const };
  },

  async resetMfa(auth: AuthContext, meta: RequestMeta, id: string, reason: string) {
    const user = await manageable(auth, id, { allowDeactivated: true });
    await clearMfa(user.id); // also removes recovery codes
    await revokeAllForUser(user.id);
    await sendEmail({
      to: user.email,
      subject: 'Your SmartDoc two-factor authentication was reset',
      text: `Hi ${user.firstName},\n\nAn administrator reset two-factor authentication on your account. You'll be asked to set it up again when you next sign in.\n\nIf you didn't ask for this, contact support immediately.`,
    });
    await audit(meta, { action: 'admin.user.reset_mfa', resourceType: 'user', resourceId: user.id, metadata: { reason } });
    return { ok: true as const };
  },

  async deleteUser(auth: AuthContext, meta: RequestMeta, id: string, { reason, closeHospitals }: Body<typeof deleteUser>) {
    const user = await manageable(auth, id);
    const result = await deleteOwnAccount(user, { closeHospitals });
    await audit(meta, { action: 'admin.user.delete', resourceType: 'user', resourceId: user.id, metadata: { reason, previousRole: user.role, ...result } });
    return { ok: true as const };
  },

  async promote(auth: AuthContext, meta: RequestMeta, id: string, reason: string) {
    const user = await repo.findUser(id);
    if (!user || user.status !== 'ACTIVE' || !user.emailVerifiedAt) throw notFound('Active, verified user');
    if (user.role === 'ADMIN' || user.role === 'SUPER_ADMIN') throw badRequest('This user is already an administrator');
    assertCanManage(auth, user);
    await repo.promote(user.id, user.role);
    // Existing sessions carry the old role: force a fresh sign-in as an admin.
    await revokeAllForUser(user.id);
    await sendEmail({
      to: user.email,
      subject: 'You are now a SmartDoc administrator',
      text: `Hi ${user.firstName},\n\nYou have been made a SmartDoc platform administrator. Sign in again. ${MFA_REQUIRED_ROLES.has('ADMIN') ? "You'll be asked to set up two-step verification before you can use the admin console." : 'We strongly recommend turning on two-step verification (Account, Security) before you use the admin console.'}\n\nIf you weren't expecting this, contact the SmartDoc super admin immediately.`,
    });
    await audit(meta, { action: 'admin.user.promote', resourceType: 'user', resourceId: user.id, metadata: { reason, fromRole: user.role } });
    return { ok: true as const };
  },

  async demote(auth: AuthContext, meta: RequestMeta, id: string, reason: string) {
    const user = await repo.findUser(id);
    if (!user || user.role !== 'ADMIN') throw notFound('Administrator');
    assertCanManage(auth, user);
    const restored = user.roleBeforeAdmin ?? 'PATIENT';
    await repo.demote(user.id, restored);
    await revokeAllForUser(user.id);
    await audit(meta, { action: 'admin.user.demote', resourceType: 'user', resourceId: user.id, metadata: { reason, toRole: restored } });
    return { ok: true as const };
  },

  /** One account in detail. Viewing it is recorded. */
  async userDetail(meta: RequestMeta, id: string) {
    const u = await repo.userDetail(id);
    if (!u) throw notFound('User');
    const [asPatient, asDoctor, rx, payments, sessions, activity, notes] = await repo.userActivity(u.id);
    await audit(meta, { action: 'admin.user.view', resourceType: 'user', resourceId: u.id });
    return {
      ...toAdminUserDto(u),
      phone: u.phone,
      emailVerified: !!u.emailVerifiedAt,
      doctor: u.doctorProfile
        ? { mdcnLicenseNumber: u.doctorProfile.mdcnLicenseNumber, specialty: u.doctorProfile.specialty, verificationStatus: u.doctorProfile.verificationStatus, onDuty: u.doctorProfile.onDuty }
        : null,
      memberships: u.memberships.map((m) => ({ hospitalId: m.hospitalId, hospital: m.hospital.name, role: m.role, active: m.active })),
      counts: { consultationsAsPatient: asPatient, consultationsAsDoctor: asDoctor, prescriptionsIssued: rx, payments },
      sessions: sessions.map((s) => ({ id: s.id, userAgent: s.userAgent, ip: s.ip, startedAt: s.createdAt.toISOString(), expiresAt: s.expiresAt.toISOString() })),
      recentActivity: activity.map((a) => ({ id: a.id.toString(), action: a.action, resourceType: a.resourceType, ip: a.ip, at: a.createdAt.toISOString() })),
      notes: notes.map(toNoteDto),
    };
  },

  /**
   * User 360: everything an admin needs to understand an account in one place. Operational facts only (counts,
   * statuses, sign-in, support, audit): no clinical content such as symptoms, triage levels or medicines.
   */
  async userOverview(meta: RequestMeta, id: string) {
    const u = await repo.userDetail(id);
    if (!u) throw notFound('User');
    const [pStatus, pChannel, dStatus, last, pay, consents, tickets, openTickets, by, about, followUps, rxIssued, rxReceived] = await repo.overview(id);
    await audit(meta, { action: 'admin.user.overview', resourceType: 'user', resourceId: id });
    const counts = (rows: { _count: number }[], key: (r: never) => string) => Object.fromEntries(rows.map((r) => [key(r as never), r._count]));
    // The audit log is append-only and not linked to users (so history never changes): look up names separately.
    const names = new Map((await repo.namesFor([...new Set([...by, ...about].map((a) => a.actorId).filter((x): x is string => !!x))])).map((n) => [n.id, `${n.firstName} ${n.lastName}`.trim()]));
    const row = (a: (typeof by)[number]) => ({
      id: a.id.toString(),
      action: a.action,
      resourceType: a.resourceType,
      resourceId: a.resourceId,
      ip: a.ip,
      at: a.createdAt.toISOString(),
      actor: a.actorId ? { id: a.actorId, name: names.get(a.actorId) ?? 'Deleted user', role: a.actorRole ?? '' } : null,
    });
    return {
      signIn: {
        password: !!u.passwordHash,
        google: !!u.googleSub,
        apple: !!u.appleSub,
        phoneVerified: !!u.phoneVerifiedAt,
        emailVerified: !!u.emailVerifiedAt,
        twoStep: !!u.mfaEnabledAt,
        failedAttempts: u.failedLoginCount,
        lockedUntil: u.lockedUntil && u.lockedUntil > new Date() ? u.lockedUntil.toISOString() : null,
        whatsapp: { optedInAt: u.whatsappOptInAt?.toISOString() ?? null, optedOutAt: u.whatsappOptOutAt?.toISOString() ?? null, lastMessageAt: u.whatsappLastInboundAt?.toISOString() ?? null },
      },
      patient: {
        consultationsByStatus: counts(pStatus, (r: { status: string }) => r.status),
        consultationsByChannel: counts(pChannel, (r: { channel: string }) => r.channel),
        prescriptions: rxReceived,
        consents: consents.map((c) => ({ hospital: c.hospital.name, scope: c.scope, grantedAt: c.grantedAt.toISOString(), revokedAt: c.revokedAt?.toISOString() ?? null })),
      },
      doctor: { casesByStatus: counts(dStatus, (r: { status: string }) => r.status), prescriptionsIssued: rxIssued },
      followUps: counts(followUps, (r: { status: string }) => r.status),
      payments: { byStatus: counts(pay, (r: { status: string }) => r.status), paidKobo: pay.find((p) => p.status === 'SUCCESS')?._sum.amountKobo ?? 0 },
      lastConsultationAt: last?.createdAt.toISOString() ?? null,
      support: { open: openTickets, recent: tickets.map((t) => ({ ...t, createdAt: t.createdAt.toISOString() })) },
      audit: { by: by.map(row), about: about.map(row) },
    };
  },

  async addNote(auth: AuthContext, meta: RequestMeta, targetId: string, body: string) {
    if (!(await repo.findUser(targetId))) throw notFound('User');
    const note = await repo.addNote(targetId, auth.userId, body);
    await audit(meta, { action: 'admin.user.note', resourceType: 'user', resourceId: targetId, metadata: { noteId: note.id } });
    return toNoteDto(note);
  },

  async signOut(auth: AuthContext, meta: RequestMeta, id: string, reason: string) {
    const user = await manageable(auth, id);
    const sessionsEnded = await repo.liveSessions(user.id);
    await revokeAllForUser(user.id);
    await audit(meta, { action: 'admin.user.sign_out', resourceType: 'user', resourceId: user.id, metadata: { reason, sessionsEnded } });
    return { ok: true as const, sessionsEnded };
  },

  hospitals: async (q: Query<typeof listHospitals>) => (await repo.hospitalsByStatus(q.status, q)).map(toAdminHospital),

  /** Approve or reject a hospital; its administrators are emailed the outcome. */
  async verifyHospital(meta: RequestMeta, id: string, { decision, note }: Body<typeof verifyHospital>) {
    const h = await repo.hospitalWithAdmins(id);
    if (!h) throw notFound('Hospital');
    if (h.closedAt) throw badRequest('This hospital closed its SmartDoc account. It needs to register again.');
    await repo.setHospitalVerification(h.id, decision);
    for (const m of h.memberships) {
      await sendEmail({
        to: m.user.email,
        subject: decision === 'VERIFIED' ? `${h.name} is verified on SmartDoc` : `Update on ${h.name}'s SmartDoc registration`,
        text:
          decision === 'VERIFIED'
            ? `Hi ${m.user.firstName},\n\n${h.name} has been verified. You can now invite your doctors and start receiving patients.`
            : `Hi ${m.user.firstName},\n\nWe couldn't verify ${h.name} yet.${note ? `\n\nReason: ${note}` : ''}\n\nReply to this email with any corrected documents.`,
      });
    }
    await audit(meta, { action: 'admin.hospital.verification', resourceType: 'hospital', resourceId: h.id, metadata: { decision, note } });
    return { ok: true as const };
  },

  pendingDoctors: async () => (await repo.pendingDoctors()).map(toPendingDoctor),

  async verifyDoctor(auth: AuthContext, meta: RequestMeta, userId: string, { decision, note }: Body<typeof verifyDoctorLicence>) {
    if (!(await repo.setDoctorVerification(userId, decision, auth.userId)).count) throw notFound('Doctor');
    await audit(meta, { action: 'admin.doctor.verification', resourceType: 'doctor', resourceId: userId, metadata: { decision, note } });
    return { ok: true as const };
  },

  async closeHospital(auth: AuthContext, meta: RequestMeta, id: string, { reason }: Body<typeof closeHospitalByAdmin>) {
    const r = await closeHospital(id, auth.userId, 'ADMIN', reason);
    await audit(meta, { action: 'admin.hospital.close', resourceType: 'hospital', resourceId: id, metadata: { reason, ...r } });
    return { ok: true as const, ...r };
  },
};
