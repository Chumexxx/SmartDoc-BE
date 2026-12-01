import type { Encounter, TriageLevel } from '@prisma/client';
import { conflict, notFound, forbidden } from '../errors/app-error.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { hospitalIdsWhere } from '../security/policies.js';
import { SEVERITY, SLA_MINUTES } from '../models/triage.model.js';
import { notify } from './notifications.service.js';
import { emitToDoctorPool, emitToEncounter, emitToHospital } from '../realtime/socket.js';
import { systemMessage } from './messages.service.js';
import { generateSummary } from './ai.service.js';
import { handoffsRepository as repo } from '../repositories/handoffs.repository.js';

const deadline = (level: TriageLevel) => new Date(Date.now() + SLA_MINUTES[level] * 60_000);

async function alertDoctors(encounter: Encounter, level: TriageLevel, targetHospitalId: string | null) {
  const ids = await repo.eligibleDoctorIds(targetHospitalId);
  await notify(
    ids,
    {
      type: 'queue.new_case',
      title: level === 'RED' ? 'EMERGENCY case waiting' : `New ${level.toLowerCase()} case waiting`,
      body: 'A patient needs a doctor. Open SmartDoc to review.',
      data: { encounterId: encounter.id, triageLevel: level },
    },
    { urgent: level === 'RED' || level === 'ORANGE', sms: level === 'RED' },
  );
  emitToDoctorPool('queue:updated', { encounterId: encounter.id, triageLevel: level });
  if (targetHospitalId) emitToHospital(targetHospitalId, 'queue:updated', { encounterId: encounter.id, triageLevel: level });
  return ids.length;
}

/**
 * Put the encounter in the doctor queue (or upgrade its urgency if it's already there).
 * Routing: the patient's preferred hospital when they've consented to it, otherwise the national pool of verified
 * on-duty doctors. An emergency never waits on one hospital.
 */
export async function requestDoctor(encounter: Encounter, level: TriageLevel, reason: string) {
  if (encounter.status === 'WITH_DOCTOR' || encounter.status === 'AWAITING_PAYMENT' || encounter.status === 'CLOSED') return null;

  const open = await repo.waitingFor(encounter.id);
  if (open) {
    if (SEVERITY[level] <= SEVERITY[open.triageLevel]) return open;
    const upgraded = await repo.update(open.id, { triageLevel: level, slaDeadline: deadline(level), reason });
    await alertDoctors(encounter, level, upgraded.targetHospitalId);
    return upgraded;
  }

  const preferred = await repo.preferredHospital(encounter.patientId);
  let targetHospitalId = preferred && (await repo.hasConsent(encounter.patientId, preferred)) ? preferred : null;
  if (level === 'RED') targetHospitalId = null;

  const handoff = await repo.create({ encounterId: encounter.id, triageLevel: level, targetHospitalId, slaDeadline: deadline(level), reason });
  await repo.updateEncounter(encounter.id, { status: 'AWAITING_DOCTOR', ...(targetHospitalId ? { hospitalId: targetHospitalId } : {}) });
  emitToEncounter(encounter.id, 'encounter:updated', { id: encounter.id, status: 'AWAITING_DOCTOR' });

  const alerted = await alertDoctors(encounter, level, targetHospitalId);
  if (alerted === 0 && targetHospitalId) {
    // Nobody on duty at the preferred hospital: widen immediately rather than waiting for the SLA.
    await repo.update(handoff.id, { targetHospitalId: null, status: 'ESCALATED', escalationCount: 1 });
    await alertDoctors(encounter, level, null);
  }
  // Summaries are prepared in the background so the doctor sees them on accept.
  generateSummary(encounter.id).catch((err) => logger.warn({ err }, 'Summary generation failed'));
  return handoff;
}

/**
 * Runs every minute (pg-boss cron). Any handoff past its SLA is widened to the national pool and the routed hospital's
 * administrators are told; repeated misses keep re-alerting and tell the patient.
 */
/** Overdue cases handled per batch, and the most batches one sweep runs (it runs again a minute later). */
const SWEEP_BATCH = 100;
const SWEEP_MAX_BATCHES = 20;

export async function escalateOverdueHandoffs(now = new Date()) {
  // Every overdue case, most severe first, in batches: with a fixed-size unordered batch, an emergency could be
  // skipped minute after minute whenever more than one batch of cases was overdue.
  const handled: string[] = [];
  for (let batch = 0; batch < SWEEP_MAX_BATCHES; batch++) {
    const overdue = await repo.overdue(now, handled, SWEEP_BATCH);
    for (const h of overdue) {
      handled.push(h.id);
      await escalate(h);
    }
    if (overdue.length < SWEEP_BATCH) break;
  }
  return handled.length;
}

/** Widen one overdue case to every on-duty doctor, tell its hospital, and reassure the patient. */
async function escalate(h: Awaited<ReturnType<typeof repo.overdue>>[number]) {
  const nextCount = h.escalationCount + 1;
  await repo.update(h.id, { status: 'ESCALATED', escalationCount: nextCount, targetHospitalId: null, slaDeadline: deadline(h.triageLevel) });
  await alertDoctors(h.encounter, h.triageLevel, null);

  const hospitalId = h.targetHospitalId ?? h.encounter.hospitalId;
  if (hospitalId) {
    await notify(
      await repo.hospitalAdminIds(hospitalId),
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

/**
 * A doctor takes the case (atomically: two doctors accepting at once can't both win). Emergencies skip payment; other
 * cases wait for the consultation fee. A case passed on from another doctor keeps its payment: never charged twice.
 */
export async function acceptHandoff(doctorId: string, encounterId: string) {
  const doctor = await repo.doctorWithUser(doctorId);
  if (doctor?.verificationStatus !== 'VERIFIED') throw forbidden('Your licence has not been verified yet');

  const handoff = await repo.waitingFor(encounterId);
  if (!handoff) throw notFound('Waiting case');
  const myHospitals = await hospitalIdsWhere(doctorId, ['DOCTOR']);
  if (!myHospitals.length) throw forbidden('You need to be part of a hospital to take cases');
  if (handoff.targetHospitalId && !myHospitals.includes(handoff.targetHospitalId)) throw notFound('Waiting case');
  if (!(await repo.claim(handoff.id, doctorId))) throw conflict('Another doctor has already taken this case');

  const encounter = await repo.encounter(encounterId);
  const hospitalId = encounter.hospitalId ?? myHospitals[0] ?? null;
  const hospital = hospitalId ? await repo.hospital(hospitalId) : null;
  const fee = hospital?.consultationFeeKobo ?? env.DEFAULT_CONSULTATION_FEE_KOBO;
  const emergency = handoff.triageLevel === 'RED';
  const settled = await repo.settledPayment(encounterId);
  const needsPayment = !emergency && fee > 0 && !settled;

  await repo.updateEncounter(encounterId, { doctorId, hospitalId, status: needsPayment ? 'AWAITING_PAYMENT' : 'WITH_DOCTOR' });
  if (emergency && !settled) await repo.waiveFee({ userId: encounter.patientId, encounterId, amountKobo: fee });

  const name = `Dr ${doctor.user.firstName} ${doctor.user.lastName}`;
  await systemMessage(encounterId, needsPayment ? `${name} has accepted your case. Pay the consultation fee of ₦${(fee / 100).toLocaleString('en-NG')} to start chatting.` : `${name} has joined the consultation.`);
  emitToEncounter(encounterId, 'encounter:updated', { id: encounterId, status: needsPayment ? 'AWAITING_PAYMENT' : 'WITH_DOCTOR', doctorId });
  emitToDoctorPool('queue:updated', { encounterId, accepted: true });
  await notify(
    [encounter.patientId],
    { type: 'encounter.doctor_joined', title: needsPayment ? 'A doctor accepted your case' : 'Your doctor has joined', body: needsPayment ? 'Complete payment to start your consultation.' : 'Open SmartDoc to continue.', data: { encounterId } },
    { urgent: true },
  );
  return { status: needsPayment ? ('AWAITING_PAYMENT' as const) : ('WITH_DOCTOR' as const), feeKobo: needsPayment ? fee : 0 };
}

/**
 * The doctor on this consultation can no longer continue it (they left the hospital, or the hospital revoked their
 * access). Put it straight back in the queue for the same hospital (an emergency goes to everyone on duty) so the
 * patient isn't stranded, and tell them. Payment already made stays with the consultation.
 */
export async function requeueEncounter(encounter: Encounter, hospitalId: string | null) {
  const level: TriageLevel = encounter.triageLevel ?? 'YELLOW';
  const targetHospitalId = level === 'RED' ? null : hospitalId;
  await repo.requeue(encounter.id, level, targetHospitalId, deadline(level));
  await systemMessage(encounter.id, 'Your doctor is no longer available for this consultation. We are connecting you to another doctor now; your history and any payment carry over.');
  emitToEncounter(encounter.id, 'encounter:updated', { id: encounter.id, status: 'AWAITING_DOCTOR', doctorId: null });
  await notify([encounter.patientId], { type: 'encounter.doctor_changed', title: 'Finding you another doctor', body: 'Your doctor is no longer available. Open SmartDoc to continue.', data: { encounterId: encounter.id } }, { urgent: true });
  if ((await alertDoctors(encounter, level, targetHospitalId)) === 0 && targetHospitalId) await alertDoctors(encounter, level, null);
}
