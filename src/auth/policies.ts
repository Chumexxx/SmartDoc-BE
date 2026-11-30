import type { Encounter } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { notFound } from '../lib/errors.js';
import type { AuthContext } from './middleware.js';

/** Hospitals where this user is an active member (any membership role). */
export async function activeHospitalIds(userId: string): Promise<string[]> {
  const rows = await prisma.hospitalMembership.findMany({
    where: { userId, active: true },
    select: { hospitalId: true },
  });
  return rows.map((r) => r.hospitalId);
}

export async function hospitalIdsWhere(userId: string, roles: ('ADMIN' | 'STAFF' | 'DOCTOR')[]) {
  const rows = await prisma.hospitalMembership.findMany({
    where: { userId, active: true, role: { in: roles } },
    select: { hospitalId: true },
  });
  return rows.map((r) => r.hospitalId);
}

async function hasActiveConsent(patientId: string, hospitalIds: string[], fullRecord: boolean) {
  if (!hospitalIds.length) return false;
  const consent = await prisma.consent.findFirst({
    where: {
      patientId,
      hospitalId: { in: hospitalIds },
      revokedAt: null,
      ...(fullRecord ? { scope: 'FULL_RECORD' as const } : {}),
    },
    select: { id: true },
  });
  return !!consent;
}

/**
 * May `auth` view this patient's medical record (profile + history)?
 *  - the patient themself
 *  - a doctor who is/was assigned to one of the patient's encounters
 *  - a doctor currently being asked to take a pending handoff for the patient (to decide whether to accept)
 *  - hospital staff/admins/doctors of a hospital the patient granted FULL_RECORD consent to
 * Doctors must have a VERIFIED licence for any of the doctor routes. Platform admins are deliberately excluded.
 */
export type PatientAccessBasis = 'SELF' | 'TREATING_DOCTOR' | 'PENDING_CASE' | 'HOSPITAL_CONSENT';

export async function patientAccessBasis(auth: AuthContext, patientId: string): Promise<PatientAccessBasis | null> {
  if (auth.userId === patientId) return 'SELF';

  if (auth.role === 'DOCTOR') {
    const doctor = await prisma.doctorProfile.findUnique({ where: { userId: auth.userId }, select: { verificationStatus: true } });
    if (doctor?.verificationStatus !== 'VERIFIED') return null;
    const treated = await prisma.encounter.findFirst({ where: { patientId, doctorId: auth.userId }, select: { id: true } });
    if (treated) return 'TREATING_DOCTOR';
    if (await isEligibleForPendingHandoff(auth.userId, { patientId })) return 'PENDING_CASE';
  }

  if (auth.role === 'DOCTOR' || auth.role === 'HOSPITAL_ADMIN' || auth.role === 'HOSPITAL_STAFF') {
    if (await hasActiveConsent(patientId, await activeHospitalIds(auth.userId), true)) return 'HOSPITAL_CONSENT';
  }
  return null;
}

export async function canAccessPatient(auth: AuthContext, patientId: string): Promise<boolean> {
  return (await patientAccessBasis(auth, patientId)) !== null;
}

/** A verified, on-duty doctor may view encounters waiting in a queue they're eligible to serve. */
async function isEligibleForPendingHandoff(doctorId: string, where: { patientId?: string; encounterId?: string }) {
  const doctor = await prisma.doctorProfile.findUnique({ where: { userId: doctorId }, select: { verificationStatus: true } });
  if (doctor?.verificationStatus !== 'VERIFIED') return false;
  const hospitalIds = await hospitalIdsWhere(doctorId, ['DOCTOR']);
  const handoff = await prisma.handoff.findFirst({
    where: {
      status: { in: ['PENDING', 'ESCALATED'] },
      encounter: { ...(where.patientId ? { patientId: where.patientId } : {}), ...(where.encounterId ? { id: where.encounterId } : {}) },
      // Hospital-targeted handoffs are visible to that hospital's doctors; untargeted ones to the whole pool.
      OR: [{ targetHospitalId: null }, { targetHospitalId: { in: hospitalIds } }],
    },
    select: { id: true },
  });
  return !!handoff;
}

/**
 * May `auth` view this encounter?
 *  - its patient, its assigned doctor
 *  - an eligible doctor while it is waiting in the queue
 *  - members of the hospital it was routed to, if the patient consented to that hospital
 */
export async function canAccessEncounter(auth: AuthContext, encounter: Pick<Encounter, 'id' | 'patientId' | 'doctorId' | 'hospitalId'>) {
  if (encounter.patientId === auth.userId) return true;
  if (encounter.doctorId && encounter.doctorId === auth.userId) return true;
  if (auth.role === 'DOCTOR' && !encounter.doctorId && (await isEligibleForPendingHandoff(auth.userId, { encounterId: encounter.id }))) {
    return true;
  }
  if ((auth.role === 'HOSPITAL_ADMIN' || auth.role === 'HOSPITAL_STAFF' || auth.role === 'DOCTOR') && encounter.hospitalId) {
    const hospitals = await activeHospitalIds(auth.userId);
    if (hospitals.includes(encounter.hospitalId)) {
      return hasActiveConsent(encounter.patientId, [encounter.hospitalId], false);
    }
  }
  return false;
}

/** May `auth` post messages / start calls in this encounter? Only the two people in the conversation. */
export function isEncounterParticipant(auth: AuthContext, encounter: Pick<Encounter, 'patientId' | 'doctorId'>) {
  return encounter.patientId === auth.userId || (!!encounter.doctorId && encounter.doctorId === auth.userId);
}

/** Load an encounter or 404 — 404 (not 403) when the caller may not see it, to avoid confirming it exists. */
export async function loadAccessibleEncounter(auth: AuthContext, id: string) {
  const encounter = await prisma.encounter.findUnique({ where: { id } });
  if (!encounter || !(await canAccessEncounter(auth, encounter))) throw notFound('Consultation');
  return encounter;
}

export async function assertHospitalRole(auth: AuthContext, hospitalId: string, roles: ('ADMIN' | 'STAFF' | 'DOCTOR')[]) {
  const ids = await hospitalIdsWhere(auth.userId, roles);
  if (!ids.includes(hospitalId)) throw notFound('Hospital');
}
