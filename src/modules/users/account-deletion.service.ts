import type { User } from '@prisma/client';
import { AppError, conflict, forbidden, notFound } from '../../core/errors/app-error.js';
import { sendEmail } from '../../integrations/email.js';
import { revokeAllForUser } from '../auth/token.service.js';
import { endMembership } from '../hospitals/membership.service.js';
import { accountDeletionRepository as repo } from './account-deletion.repository.js';

/**
 * Deleting accounts and closing hospitals.
 *
 *  - Anyone can delete their own account (except the super admin, which is handed over from the server CLI).
 *    Personal details are erased and every session ends; clinical records stay only as long as the law requires.
 *  - A doctor leaves every hospital; their open consultations go back to the queue.
 *  - Hospitals give doctors access to SmartDoc, so when a hospital closes its account every doctor's access through it
 *    ends at once (doctors at other hospitals carry on there), its administrators' accounts are closed, patients'
 *    consent to it ends, and its waiting cases go to every doctor on duty.
 *  - The last administrator of a hospital can only delete their account by closing the hospital too, so a hospital is
 *    never left without anyone in charge.
 */

const CLOSED_REASON = 'The hospital closed its SmartDoc account';

/** Hospitals where this user is the only active administrator. */
export async function soleAdminHospitals(userId: string) {
  const out: { id: string; name: string; doctors: number }[] = [];
  for (const m of await repo.adminMembershipsOf(userId)) {
    if (m.hospital.closedAt) continue;
    if ((await repo.countActive(m.hospitalId, 'ADMIN')) === 1) out.push({ id: m.hospitalId, name: m.hospital.name, doctors: await repo.countActive(m.hospitalId, 'DOCTOR') });
  }
  return out;
}

/** What deleting this account will do: shown in the confirmation dialog before anything happens. */
export async function deletionPreview(user: Pick<User, 'id' | 'role' | 'mfaEnabledAt'>) {
  const [soleAdmin, memberships, openConsultations] = await Promise.all([soleAdminHospitals(user.id), repo.activeMembershipsOf(user.id), repo.openConsultationsAsDoctor(user.id)]);
  return {
    canDelete: user.role !== 'SUPER_ADMIN',
    blockedReason: user.role === 'SUPER_ADMIN' ? 'The super admin account can only be handed over or removed from the server.' : null,
    needsSecondFactor: !!user.mfaEnabledAt,
    hospitals: memberships.map((m) => ({ id: m.hospitalId, name: m.hospital.name, role: m.role })),
    soleAdminOf: soleAdmin,
    openConsultations,
  };
}

/** Erase personal details and end every session. Clinical records are kept (and stay linked) as the law requires. */
export async function eraseUser(userId: string) {
  await repo.erasePersonalData(userId);
  await revokeAllForUser(userId);
}

/** Close a hospital's SmartDoc account. Every member's access through it ends now. */
export async function closeHospital(hospitalId: string, actorId: string, by: 'HOSPITAL' | 'ADMIN', reason: string | null) {
  const h = await repo.hospital(hospitalId);
  if (!h) throw notFound('Hospital');
  if (h.closedAt) throw conflict('This hospital’s account is already closed');

  // Stop new access first: closed hospitals drop out of search, consent and invitations.
  await repo.markHospitalClosed(hospitalId, actorId, reason);
  const why = reason ? `${CLOSED_REASON}: ${reason}` : CLOSED_REASON;
  const members = await repo.activeMembersOf(hospitalId);
  let requeued = 0;
  for (const m of members) requeued += (await endMembership({ hospitalId, userId: m.userId, by, actorId, reason: why, hospitalClosing: true })).requeued;
  await repo.releaseHospital(hospitalId);

  // Doctors are told; administrators who run no other hospital have their accounts closed with it.
  const doctors = members.filter((m) => m.role === 'DOCTOR');
  for (const d of doctors) {
    const elsewhere = await repo.countActiveMembershipsOf(d.userId);
    await sendEmail({
      to: d.user.email,
      subject: `${h.name} has closed its SmartDoc account`,
      text: `Hi ${d.user.firstName},\n\n${h.name} has closed its SmartDoc account, so your access through it has ended. Its patients and consultations are no longer available to you.${elsewhere ? '\n\nYou still have access through your other hospitals.' : '\n\nYou are not part of any other hospital, so you are off duty. Another hospital can invite you to continue on SmartDoc.'}`,
    });
  }
  let adminAccountsClosed = 0;
  for (const a of members.filter((m) => m.role === 'ADMIN')) {
    if (await repo.countActiveMembershipsOf(a.userId)) continue;
    await sendEmail({ to: a.user.email, subject: `${h.name}'s SmartDoc account is closed`, text: `Hi ${a.user.firstName},\n\n${h.name}'s SmartDoc account has been closed, and so has your administrator login. Records are kept only as long as the law requires.\n\nIf this was a mistake, contact SmartDoc support.` });
    await eraseUser(a.userId);
    adminAccountsClosed++;
  }
  return { doctorsRemoved: doctors.length, adminAccountsClosed, requeued };
}

/** Refuse up front (before any code is used up) when the account can't be deleted as asked. */
export async function assertCanDelete(user: Pick<User, 'id' | 'role'>, opts: { closeHospitals: boolean }) {
  if (user.role === 'SUPER_ADMIN') throw forbidden('The super admin account can only be handed over or removed from the server.');
  const sole = await soleAdminHospitals(user.id);
  if (sole.length && !opts.closeHospitals) {
    throw new AppError(409, 'SOLE_HOSPITAL_ADMIN', `You are the only administrator of ${sole.map((s) => s.name).join(', ')}. Add another administrator first, or confirm that the hospital's account should be closed too.`, { hospitals: sole });
  }
  return sole;
}

/** Delete an account (see the rules at the top). */
export async function deleteOwnAccount(user: Pick<User, 'id' | 'role'>, opts: { closeHospitals: boolean }) {
  const sole = await assertCanDelete(user, opts);
  for (const s of sole) await closeHospital(s.id, user.id, 'HOSPITAL', 'Its last administrator deleted their account');
  // Leave every remaining hospital (doctors' open consultations go back to the queue).
  let requeued = 0;
  for (const m of await repo.activeMembershipsOf(user.id)) {
    requeued += (await endMembership({ hospitalId: m.hospitalId, userId: user.id, by: 'DOCTOR', actorId: user.id, reason: 'Account deleted', hospitalClosing: m.role === 'ADMIN' })).requeued;
  }
  await eraseUser(user.id);
  return { hospitalsClosed: sole.length, requeued };
}
