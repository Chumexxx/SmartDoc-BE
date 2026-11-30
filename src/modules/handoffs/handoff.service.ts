import type { Encounter, TriageLevel } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { conflict, notFound, forbidden } from '../../core/errors/app-error.js';
import { env } from '../../config/env.js';
import { logger } from '../../core/logging/logger.js';
import { SEVERITY, SLA_MINUTES } from '../triage/triage.model.js';
import { notify } from '../notifications/notification.service.js';
import { emitToDoctorPool, emitToEncounter, emitToHospital } from '../../realtime/socket.js';
import { systemMessage } from '../encounters/message.service.js';
import { hospitalIdsWhere } from '../../core/access/policies.js';
import { generateSummary } from '../ai/ai.service.js';

const deadline = (level: TriageLevel) => new Date(Date.now() + SLA_MINUTES[level] * 60_000);

async function eligibleDoctorIds(targetHospitalId: string | null): Promise<string[]> {
  const doctors = await prisma.doctorProfile.findMany({
    where: {
      verificationStatus: 'VERIFIED',
      onDuty: true,
      user: {
        status: 'ACTIVE',
        ...(targetHospitalId ? { memberships: { some: { hospitalId: targetHospitalId, role: 'DOCTOR', active: true } } } : {}),
      },
    },
    select: { userId: true },
  });
  return doctors.map((d) => d.userId);
}

async function alertDoctors(encounter: Encounter, level: TriageLevel, targetHospitalId: string | null) {
  const ids = await eligibleDoctorIds(targetHospitalId);
  const urgent = level === 'RED' || level === 'ORANGE';
  await notify(
    ids,
    {
      type: 'queue.new_case',
      title: level === 'RED' ? 'EMERGENCY case waiting' : `New ${level.toLowerCase()} case waiting`,
      body: 'A patient needs a doctor. Open SmartDoc to review.',
      data: { encounterId: encounter.id, triageLevel: level },
    },
    { urgent, sms: level === 'RED' },
  );
  emitToDoctorPool('queue:updated', { encounterId: encounter.id, triageLevel: level });
  if (targetHospitalId) emitToHospital(targetHospitalId, 'queue:updated', { encounterId: encounter.id, triageLevel: level });
  return ids.length;
}

/**
 * Put the encounter in the doctor queue (or upgrade its urgency if it's already there).
 * Routing: the patient's preferred hospital when they've consented to it, otherwise the national
 * pool of verified on-duty doctors.
 */
export async function requestDoctor(encounter: Encounter, level: TriageLevel, reason: string) {
  if (encounter.status === 'WITH_DOCTOR' || encounter.status === 'AWAITING_PAYMENT' || encounter.status === 'CLOSED') return null;

  const open = await prisma.handoff.findFirst({ where: { encounterId: encounter.id, status: { in: ['PENDING', 'ESCALATED'] } } });
  if (open) {
    if (SEVERITY[level] <= SEVERITY[open.triageLevel]) return open;
    const upgraded = await prisma.handoff.update({ where: { id: open.id }, data: { triageLevel: level, slaDeadline: deadline(level), reason } });
    await alertDoctors(encounter, level, upgraded.targetHospitalId);
    return upgraded;
  }

  const profile = await prisma.patientProfile.findUnique({ where: { userId: encounter.patientId }, select: { preferredHospitalId: true } });
  let targetHospitalId: string | null = null;
  if (profile?.preferredHospitalId) {
    const consent = await prisma.consent.findFirst({ where: { patientId: encounter.patientId, hospitalId: profile.preferredHospitalId, revokedAt: null } });
    if (consent) targetHospitalId = profile.preferredHospitalId;
  }
  // An emergency never waits on one hospital: go straight to everyone on duty.
  if (level === 'RED') targetHospitalId = null;

  const handoff = await prisma.handoff.create({
    data: { encounterId: encounter.id, triageLevel: level, targetHospitalId, slaDeadline: deadline(level), reason },
  });
  await prisma.encounter.update({
    where: { id: encounter.id },
    data: { status: 'AWAITING_DOCTOR', ...(targetHospitalId ? { hospitalId: targetHospitalId } : {}) },
  });
  emitToEncounter(encounter.id, 'encounter:updated', { id: encounter.id, status: 'AWAITING_DOCTOR' });

  const alerted = await alertDoctors(encounter, level, targetHospitalId);
  if (alerted === 0 && targetHospitalId) {
    // Nobody on duty at the preferred hospital: widen immediately rather than waiting for the SLA.
    await prisma.handoff.update({ where: { id: handoff.id }, data: { targetHospitalId: null, status: 'ESCALATED', escalationCount: 1 } });
    await alertDoctors(encounter, level, null);
  }
  // Summaries are prepared in the background so the doctor sees them on accept.
  generateSummary(encounter.id).catch((err) => logger.warn({ err }, 'Summary generation failed'));
  return handoff;
}

/**
 * Runs every minute (pg-boss cron). Any handoff past its SLA is widened to the national pool and the
 * routed hospital's admins are told; repeated misses keep re-alerting and tell the patient.
 */
export async function escalateOverdueHandoffs(now = new Date()) {
  const overdue = await prisma.handoff.findMany({
    where: { status: { in: ['PENDING', 'ESCALATED'] }, slaDeadline: { lt: now } },
    include: { encounter: true },
    take: 100,
  });
  for (const h of overdue) {
    const nextCount = h.escalationCount + 1;
    await prisma.handoff.update({
      where: { id: h.id },
      data: { status: 'ESCALATED', escalationCount: nextCount, targetHospitalId: null, slaDeadline: deadline(h.triageLevel) },
    });
    await alertDoctors(h.encounter, h.triageLevel, null);

    const hospitalId = h.targetHospitalId ?? h.encounter.hospitalId;
    if (hospitalId) {
      const admins = await prisma.hospitalMembership.findMany({ where: { hospitalId, role: 'ADMIN', active: true }, select: { userId: true } });
      await notify(
        admins.map((a) => a.userId),
        { type: 'queue.sla_breach', title: `${h.triageLevel} case waiting too long`, body: 'A case has passed its response time. Assign a doctor.', data: { encounterId: h.encounterId } },
        { urgent: true, sms: h.triageLevel === 'RED' },
      );
    }
    if (nextCount === 1 || nextCount % 3 === 0) {
      await systemMessage(
        h.encounterId,
        h.triageLevel === 'RED' || h.triageLevel === 'ORANGE'
          ? "We're still connecting you to a doctor. If you feel worse, go to the nearest emergency department or call 112 now."
          : "We're still finding a doctor for you. Thank you for waiting.",
      );
    }
  }
  return overdue.length;
}

/**
 * A doctor takes the case. Uses a conditional update so two doctors accepting at once can't both win.
 * Emergencies skip payment; other cases wait for the consultation fee before the doctor chat opens.
 */
export async function acceptHandoff(doctorId: string, encounterId: string) {
  const doctor = await prisma.doctorProfile.findUnique({ where: { userId: doctorId }, include: { user: true } });
  if (doctor?.verificationStatus !== 'VERIFIED') throw forbidden('Your licence has not been verified yet');

  const handoff = await prisma.handoff.findFirst({ where: { encounterId, status: { in: ['PENDING', 'ESCALATED'] } } });
  if (!handoff) throw notFound('Waiting case');
  const myHospitals = await hospitalIdsWhere(doctorId, ['DOCTOR']);
  if (!myHospitals.length) throw forbidden('You need to be part of a hospital to take cases');
  if (handoff.targetHospitalId && !myHospitals.includes(handoff.targetHospitalId)) throw notFound('Waiting case');

  const won = await prisma.handoff.updateMany({
    where: { id: handoff.id, status: { in: ['PENDING', 'ESCALATED'] } },
    data: { status: 'ACCEPTED', acceptedById: doctorId, acceptedAt: new Date() },
  });
  if (!won.count) throw conflict('Another doctor has already taken this case');

  const encounter = await prisma.encounter.findUniqueOrThrow({ where: { id: encounterId } });
  const hospitalId = encounter.hospitalId ?? myHospitals[0] ?? null;
  const hospital = hospitalId ? await prisma.hospital.findUnique({ where: { id: hospitalId } }) : null;
  const fee = hospital?.consultationFeeKobo ?? env.DEFAULT_CONSULTATION_FEE_KOBO;
  const emergency = handoff.triageLevel === 'RED';
  // A consultation passed on from another doctor keeps its payment (or emergency waiver): never charge twice.
  const settled = await prisma.payment.findFirst({ where: { encounterId, status: { in: ['SUCCESS', 'WAIVED'] } }, select: { id: true } });
  const needsPayment = !emergency && fee > 0 && !settled;

  await prisma.encounter.update({
    where: { id: encounterId },
    data: { doctorId, hospitalId, status: needsPayment ? 'AWAITING_PAYMENT' : 'WITH_DOCTOR' },
  });
  if (emergency && !settled) {
    await prisma.payment.create({
      data: { userId: encounter.patientId, encounterId, amountKobo: fee, status: 'WAIVED', reference: `waived_${encounterId}` },
    });
  }

  const name = `Dr ${doctor.user.firstName} ${doctor.user.lastName}`;
  await systemMessage(
    encounterId,
    needsPayment
      ? `${name} has accepted your case. Pay the consultation fee of ₦${(fee / 100).toLocaleString('en-NG')} to start chatting.`
      : `${name} has joined the consultation.`,
  );
  emitToEncounter(encounterId, 'encounter:updated', { id: encounterId, status: needsPayment ? 'AWAITING_PAYMENT' : 'WITH_DOCTOR', doctorId });
  emitToDoctorPool('queue:updated', { encounterId, accepted: true });
  await notify([encounter.patientId], {
    type: 'encounter.doctor_joined',
    title: needsPayment ? 'A doctor accepted your case' : 'Your doctor has joined',
    body: needsPayment ? 'Complete payment to start your consultation.' : 'Open SmartDoc to continue.',
    data: { encounterId },
  }, { urgent: true });
  return { status: needsPayment ? ('AWAITING_PAYMENT' as const) : ('WITH_DOCTOR' as const), feeKobo: needsPayment ? fee : 0 };
}

/**
 * The doctor on this consultation can no longer continue it (they left the hospital, or the hospital revoked their
 * access). Put it straight back in the queue for the same hospital — an emergency goes to everyone on duty — so the
 * patient isn't stranded, and tell them. Payment already made stays with the consultation.
 */
export async function requeueEncounter(encounter: Encounter, hospitalId: string | null) {
  const level: TriageLevel = encounter.triageLevel ?? 'YELLOW';
  const targetHospitalId = level === 'RED' ? null : hospitalId;
  await prisma.$transaction([
    prisma.encounter.update({ where: { id: encounter.id }, data: { doctorId: null, status: 'AWAITING_DOCTOR' } }),
    prisma.handoff.create({ data: { encounterId: encounter.id, triageLevel: level, targetHospitalId, slaDeadline: deadline(level), reason: 'Previous doctor is no longer available' } }),
  ]);
  await systemMessage(encounter.id, 'Your doctor is no longer available for this consultation. We are connecting you to another doctor now; your history and any payment carry over.');
  emitToEncounter(encounter.id, 'encounter:updated', { id: encounter.id, status: 'AWAITING_DOCTOR', doctorId: null });
  await notify([encounter.patientId], { type: 'encounter.doctor_changed', title: 'Finding you another doctor', body: 'Your doctor is no longer available. Open SmartDoc to continue.', data: { encounterId: encounter.id } }, { urgent: true });
  const alerted = await alertDoctors(encounter, level, targetHospitalId);
  if (alerted === 0 && targetHospitalId) await alertDoctors(encounter, level, null);
}
