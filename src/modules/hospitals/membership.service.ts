import type { MembershipEndedBy, MembershipRole } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { badRequest, notFound } from '../../core/errors/app-error.js';
import { sendEmail } from '../../integrations/email.js';
import { notify } from '../notifications/notification.service.js';
import { requeueEncounter } from '../handoffs/handoff.service.js';

/**
 * Doctors move between hospitals. A doctor's membership of a hospital ends when they resign, when the hospital revokes
 * their access (they no longer work there, or the hospital is no longer confident in them), or when SmartDoc removes
 * it. From that moment:
 *  - they can't see that hospital's queue, its patients (care-team access) or consultations they had there;
 *  - their open consultations there go straight back to that hospital's queue, and the patients are told;
 *  - if it was their last hospital they go off duty and can't take cases until another hospital adds them.
 * Licence verification belongs to the doctor, so it carries over when they join another hospital.
 */
export async function endMembership(opts: { hospitalId: string; userId: string; by: MembershipEndedBy; actorId: string; reason: string | null; hospitalClosing?: boolean }) {
  const m = await prisma.hospitalMembership.findUnique({
    where: { userId_hospitalId: { userId: opts.userId, hospitalId: opts.hospitalId } },
    include: { hospital: { select: { name: true } }, user: { select: { email: true, firstName: true } } },
  });
  if (!m || !m.active) throw notFound('Active member');
  if (m.role === 'ADMIN' && !opts.hospitalClosing) {
    const admins = await prisma.hospitalMembership.count({ where: { hospitalId: opts.hospitalId, role: 'ADMIN', active: true } });
    if (admins <= 1) throw badRequest('A hospital needs at least one administrator. Invite another administrator first.');
  }

  await prisma.hospitalMembership.update({
    where: { id: m.id },
    data: { active: false, endedAt: new Date(), endedBy: opts.by, endedById: opts.actorId, endReason: opts.reason },
  });

  let requeued = 0;
  if (m.role === 'DOCTOR') {
    const stillAt = await prisma.hospitalMembership.count({ where: { userId: opts.userId, role: 'DOCTOR', active: true } });
    if (!stillAt) await prisma.doctorProfile.updateMany({ where: { userId: opts.userId }, data: { onDuty: false, onDutySince: null } });
    const open = await prisma.encounter.findMany({
      where: {
        doctorId: opts.userId,
        status: { in: ['WITH_DOCTOR', 'AWAITING_PAYMENT'] },
        OR: [{ hospitalId: opts.hospitalId }, ...(stillAt ? [] : [{ hospitalId: null }])],
      },
    });
    // A closing hospital has no doctors left to take the case: send it to everyone on duty.
    for (const e of open) await requeueEncounter(e, opts.hospitalClosing ? null : (e.hospitalId ?? opts.hospitalId));
    requeued = open.length;
  }

  // Tell the other side.
  if (opts.hospitalClosing) {
    // closeHospital() tells everyone once.
  } else if (opts.by === 'HOSPITAL' || opts.by === 'ADMIN') {
    await sendEmail({
      to: m.user.email,
      subject: `Your access to ${m.hospital.name} on SmartDoc has ended`,
      text: `Hi ${m.user.firstName},\n\n${opts.by === 'HOSPITAL' ? m.hospital.name : 'SmartDoc'} has ended your access to ${m.hospital.name} on SmartDoc.${opts.reason ? `\n\nReason given: ${opts.reason}` : ''}\n\nYou can no longer see this hospital's patients or queue. Any consultations you had open there have been passed to another doctor. Your SmartDoc account and licence verification are unchanged.\n\nIf you think this is a mistake, contact the hospital or SmartDoc support.`,
    });
    await notify([opts.userId], { type: 'membership.ended', title: `Access to ${m.hospital.name} ended`, body: 'Open SmartDoc for details.', data: { hospitalId: opts.hospitalId } });
  } else {
    const admins = await prisma.hospitalMembership.findMany({ where: { hospitalId: opts.hospitalId, role: 'ADMIN', active: true }, select: { userId: true } });
    await notify(admins.map((a) => a.userId), { type: 'membership.resigned', title: 'A doctor left your hospital', body: requeued ? `${requeued} open consultation(s) went back to your queue.` : 'Open SmartDoc for details.', data: { hospitalId: opts.hospitalId, userId: opts.userId } });
  }
  return { role: m.role, requeued };
}

/** Add (or re-add) someone to a hospital. Re-joining reuses the old membership row and clears how it ended. */
export async function joinHospital(userId: string, hospitalId: string, role: MembershipRole) {
  return prisma.hospitalMembership.upsert({
    where: { userId_hospitalId: { userId, hospitalId } },
    create: { userId, hospitalId, role },
    update: { role, active: true, joinedAt: new Date(), endedAt: null, endedBy: null, endedById: null, endReason: null },
  });
}
