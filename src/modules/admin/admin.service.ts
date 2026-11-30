import type { Role, User, UserStatus } from '@prisma/client';
import { badRequest, forbidden, notFound } from '../../core/errors/app-error.js';
import { MFA_REQUIRED_ROLES } from '../../core/access/permissions.js';
import type { AuthContext } from '../../middleware/auth.middleware.js';
import { sendEmail } from '../../integrations/email.js';
import { revokeAllForUser } from '../auth/token.service.js';
import { clearMfa } from '../auth/mfa.service.js';
import { closeHospital, deleteOwnAccount } from '../users/account-deletion.service.js';
import { adminRepository as repo } from './admin.repository.js';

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

/** Platform administration: accounts, verification, notes. Admins never get clinical access. */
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

  searchUsers: (q: { page: number; pageSize: number; q?: string; role?: Role; status?: UserStatus }) => repo.searchUsers(q),

  /** Suspending signs the person out everywhere and takes a doctor off duty. */
  async setStatus(auth: AuthContext, id: string, status: 'ACTIVE' | 'SUSPENDED') {
    const user = await manageable(auth, id);
    await repo.setStatus(user.id, status);
    if (status === 'SUSPENDED') {
      await revokeAllForUser(user.id);
      await repo.takeOffDuty(user.id);
    }
  },

  async resetMfa(auth: AuthContext, id: string) {
    const user = await manageable(auth, id, { allowDeactivated: true });
    await clearMfa(user.id); // also removes recovery codes
    await revokeAllForUser(user.id);
    await sendEmail({
      to: user.email,
      subject: 'Your SmartDoc two-factor authentication was reset',
      text: `Hi ${user.firstName},\n\nAn administrator reset two-factor authentication on your account. You'll be asked to set it up again when you next sign in.\n\nIf you didn't ask for this, contact support immediately.`,
    });
  },

  async deleteUser(auth: AuthContext, id: string, closeHospitals: boolean) {
    const user = await manageable(auth, id);
    return { user, result: await deleteOwnAccount(user, { closeHospitals }) };
  },

  async promote(auth: AuthContext, id: string) {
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
    return user;
  },

  async demote(auth: AuthContext, id: string) {
    const user = await repo.findUser(id);
    if (!user || user.role !== 'ADMIN') throw notFound('Administrator');
    assertCanManage(auth, user);
    const restored = user.roleBeforeAdmin ?? 'PATIENT';
    await repo.demote(user.id, restored);
    await revokeAllForUser(user.id);
    return restored;
  },

  async userDetail(id: string) {
    const u = await repo.userDetail(id);
    if (!u) throw notFound('User');
    const [asPatient, asDoctor, rx, payments, sessions, activity, notes] = await repo.userActivity(u.id);
    return { u, asPatient, asDoctor, rx, payments, sessions, activity, notes };
  },

  async addNote(authorId: string, targetId: string, body: string) {
    if (!(await repo.findUser(targetId))) throw notFound('User');
    return repo.addNote(targetId, authorId, body);
  },

  async signOut(auth: AuthContext, id: string) {
    const user = await manageable(auth, id);
    const live = await repo.liveSessions(user.id);
    await revokeAllForUser(user.id);
    return live;
  },

  hospitals: (status: 'PENDING' | 'VERIFIED' | 'REJECTED', page: { page: number; pageSize: number }) => repo.hospitalsByStatus(status, page),

  /** Approve or reject a hospital; its administrators are emailed the outcome. */
  async verifyHospital(id: string, decision: 'VERIFIED' | 'REJECTED', note?: string) {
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
  },

  pendingDoctors: () => repo.pendingDoctors(),

  async verifyDoctor(adminId: string, userId: string, decision: 'VERIFIED' | 'REJECTED') {
    if (!(await repo.setDoctorVerification(userId, decision, adminId)).count) throw notFound('Doctor');
  },

  closeHospital: (adminId: string, id: string, reason: string) => closeHospital(id, adminId, 'ADMIN', reason),
};
