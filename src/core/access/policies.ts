import type { Encounter } from '@prisma/client';
import { prisma } from '../database/prisma.js';
import { notFound } from '../errors/app-error.js';
import { env } from '../../config/env.js';
import type { AuthContext } from '../../middleware/auth.middleware.js';

/** Hospitals where this user is an active member (any membership role). */
export async function activeHospitalIds(userId: string): Promise<string[]> {
  const rows = await prisma.hospitalMembership.findMany({
    where: { userId, active: true },
    select: { hospitalId: true },
  });
  return rows.map((r) => r.hospitalId);
}

export async function hospitalIdsWhere(userId: string, roles: ('ADMIN' | 'DOCTOR')[]) {
  const rows = await prisma.hospitalMembership.findMany({
    where: { userId, active: true, role: { in: roles } },
    select: { hospitalId: true },
  });
  return rows.map((r) => r.hospitalId);
}

/**
 * Where a doctor works now, and hospitals they have left. Every doctor belongs to at least one hospital: with none
 * active they can't see patients or take cases, and consultations from a hospital they left are off limits.
 */
export async function doctorHospitals(doctorId: string) {
  const rows = await prisma.hospitalMembership.findMany({ where: { userId: doctorId, role: 'DOCTOR' }, select: { hospitalId: true, active: true } });
  return { active: rows.filter((r) => r.active).map((r) => r.hospitalId), left: rows.filter((r) => !r.active).map((r) => r.hospitalId) };
}

/** Prisma filter: consultations not at a hospital the doctor has left. (Explicit null branch: NOT IN drops NULLs.) */
const notAtHospitalsLeft = (left: string[]) => (left.length ? { OR: [{ hospitalId: null }, { hospitalId: { notIn: left } }] } : {});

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
 * May `auth` view this patient's medical record — their ENTIRE history, from every hospital and doctor?
 *
 *  - SELF              the patient themself
 *  - TREATING_DOCTOR   a verified doctor assigned to one of the patient's consultations, while it is open and for
 *                      CARE_ACCESS_DAYS after it closes ("during their time as their doctor")
 *  - CARE_TEAM         a verified doctor who is an ACTIVE member of a hospital caring for the patient (a consultation
 *                      routed there that is open or closed within CARE_ACCESS_DAYS) — colleagues covering or advising
 *  - PENDING_CASE      a verified doctor eligible to take the patient's waiting case, deciding whether to accept
 *  - HOSPITAL_CONSENT  doctors/staff of a hospital the patient granted FULL_RECORD consent to (no expiry; the patient
 *                      withdraws it when they choose)
 *
 * When the care window ends, or a doctor leaves (or is removed from) the hospital, access stops automatically: they lose
 * care-team access there and their own consultations at that hospital. A doctor with no active hospital sees nothing.
 * Platform admins are deliberately excluded.
 */
export type PatientAccessBasis = 'SELF' | 'TREATING_DOCTOR' | 'CARE_TEAM' | 'PENDING_CASE' | 'HOSPITAL_CONSENT';

export interface PatientAccess {
  basis: PatientAccessBasis;
  /** When access ends on its own; null = while the consultation is open, or no time limit (self / consent). */
  until: Date | null;
}

const careWindowStart = () => new Date(Date.now() - env.CARE_ACCESS_DAYS * 86400_000);
/** Consultations that still confer access: open, or closed within the care window. */
const inCareWindow = () => ({ OR: [{ status: { not: 'CLOSED' as const } }, { closedAt: { gte: careWindowStart() } }] });

function accessEnds(encounters: { status: string; closedAt: Date | null }[]): Date | null {
  if (encounters.some((e) => e.status !== 'CLOSED')) return null;
  const last = Math.max(...encounters.map((e) => e.closedAt?.getTime() ?? 0));
  return new Date(last + env.CARE_ACCESS_DAYS * 86400_000);
}

export async function patientAccess(auth: AuthContext, patientId: string): Promise<PatientAccess | null> {
  if (auth.userId === patientId) return { basis: 'SELF', until: null };

  if (auth.role === 'DOCTOR') {
    const doctor = await prisma.doctorProfile.findUnique({ where: { userId: auth.userId }, select: { verificationStatus: true } });
    if (doctor?.verificationStatus !== 'VERIFIED') return null;

    const { active: myHospitals, left } = await doctorHospitals(auth.userId);
    if (!myHospitals.length) return null;

    const mine = await prisma.encounter.findMany({
      where: { patientId, doctorId: auth.userId, AND: [inCareWindow(), notAtHospitalsLeft(left)] },
      select: { status: true, closedAt: true },
    });
    if (mine.length) return { basis: 'TREATING_DOCTOR', until: accessEnds(mine) };

    {
      const atMyHospital = await prisma.encounter.findMany({
        where: { patientId, hospitalId: { in: myHospitals }, ...inCareWindow() },
        select: { status: true, closedAt: true },
      });
      if (atMyHospital.length) return { basis: 'CARE_TEAM', until: accessEnds(atMyHospital) };
    }
    if (await isEligibleForPendingHandoff(auth.userId, { patientId })) return { basis: 'PENDING_CASE', until: null };
  }

  if (auth.role === 'DOCTOR' || auth.role === 'HOSPITAL') {
    if (await hasActiveConsent(patientId, await activeHospitalIds(auth.userId), true)) return { basis: 'HOSPITAL_CONSENT', until: null };
  }
  return null;
}

export async function patientAccessBasis(auth: AuthContext, patientId: string): Promise<PatientAccessBasis | null> {
  return (await patientAccess(auth, patientId))?.basis ?? null;
}

export async function canAccessPatient(auth: AuthContext, patientId: string): Promise<boolean> {
  return (await patientAccess(auth, patientId)) !== null;
}

/** Bases that let a clinician open ANY of the patient's consultations (read-only), whichever hospital it was at. */
const FULL_HISTORY: ReadonlySet<PatientAccessBasis> = new Set(['TREATING_DOCTOR', 'CARE_TEAM', 'HOSPITAL_CONSENT']);

/** A verified, on-duty doctor may view encounters waiting in a queue they're eligible to serve. */
async function isEligibleForPendingHandoff(doctorId: string, where: { patientId?: string; encounterId?: string }) {
  const doctor = await prisma.doctorProfile.findUnique({ where: { userId: doctorId }, select: { verificationStatus: true } });
  if (doctor?.verificationStatus !== 'VERIFIED') return false;
  const hospitalIds = await hospitalIdsWhere(doctorId, ['DOCTOR']);
  if (!hospitalIds.length) return false; // a doctor with no hospital can't take cases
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
  if (encounter.doctorId && encounter.doctorId === auth.userId) {
    if (auth.role !== 'DOCTOR') return true;
    const { active, left } = await doctorHospitals(auth.userId);
    if (active.length && !(encounter.hospitalId && left.includes(encounter.hospitalId))) return true;
  }
  if (auth.role === 'DOCTOR' && !encounter.doctorId && (await isEligibleForPendingHandoff(auth.userId, { encounterId: encounter.id }))) {
    return true;
  }
  if ((auth.role === 'HOSPITAL' || auth.role === 'DOCTOR') && encounter.hospitalId) {
    const hospitals = await activeHospitalIds(auth.userId);
    if (hospitals.includes(encounter.hospitalId) && (await hasActiveConsent(encounter.patientId, [encounter.hospitalId], false))) return true;
  }
  // The patient's whole history: a clinician with a full-history basis can read their other consultations too.
  if (auth.role === 'DOCTOR' || auth.role === 'HOSPITAL') {
    const access = await patientAccess(auth, encounter.patientId);
    if (access && FULL_HISTORY.has(access.basis)) return true;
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

export async function assertHospitalRole(auth: AuthContext, hospitalId: string, roles: ('ADMIN' | 'DOCTOR')[]) {
  const ids = await hospitalIdsWhere(auth.userId, roles);
  if (!ids.includes(hospitalId)) throw notFound('Hospital');
}
