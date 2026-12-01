import type { Prisma } from '@prisma/client';
import { env } from '../config/env.js';
import { notFound } from '../errors/app-error.js';
import { decryptJson } from '../security/crypto.js';
import { activeHospitalIds, doctorHospitals, patientAccess } from '../security/policies.js';
import type { AuthContext } from '../middleware/auth.middleware.js';
import type { ClinicalSummaryContent } from '../integrations/llm.client.js';
import { toEncounterSummary, toTriageDto } from '../dtos/encounters.dto.js';
import { toPatientProfileDto } from '../dtos/patients.dto.js';
import { toPersonDto } from '../dtos/users.dto.js';
import { clinicalRepository as repo } from '../repositories/clinical.repository.js';
import { BASIS_LABEL, ageInYears } from '../models/clinical.model.js';
import { toPrescriptionDto } from '../dtos/clinical.dto.js';
import type { RequestMeta } from '../models/request.model.js';
import { audit } from './audit.service.js';

/**
 * Clinicians pulling patient records. Access always has a lawful basis (see core/access/policies.ts), checked on every
 * request; the basis is returned to the screen and written to the audit trail, and the patient can see every access.
 */
export const patientRecordsService = {
  /** "My patients": everyone the clinician may currently open, with the basis for each. */
  async myPatients(auth: AuthContext, q?: string) {
    if (auth.role === 'DOCTOR' && (await repo.doctorProfile(auth.userId))?.verificationStatus !== 'VERIFIED') return [];
    const hospitals = await activeHospitalIds(auth.userId);
    const scope = auth.role === 'DOCTOR' ? await doctorHospitals(auth.userId) : { active: [], left: [] };
    if (auth.role === 'DOCTOR' && !scope.active.length) return []; // no hospital, no patients
    const leftHospital = (id: string | null) => !!id && scope.left.includes(id);
    const windowStart = new Date(Date.now() - env.CARE_ACCESS_DAYS * 86400_000);
    const live = { OR: [{ status: { not: 'CLOSED' as const } }, { closedAt: { gte: windowStart } }] };
    const nameFilter: Prisma.UserWhereInput = q ? { OR: [{ firstName: { contains: q, mode: 'insensitive' } }, { lastName: { contains: q, mode: 'insensitive' } }] } : {};
    const routes: Prisma.UserWhereInput[] = [
      ...(auth.role === 'DOCTOR'
        ? [{ patientEncounters: { some: { doctorId: auth.userId, AND: [live, scope.left.length ? { OR: [{ hospitalId: null }, { hospitalId: { notIn: scope.left } }] } : {}] } } }]
        : []),
      ...(scope.active.length ? [{ patientEncounters: { some: { hospitalId: { in: scope.active }, ...live } } }] : []),
      ...(hospitals.length ? [{ consentsGiven: { some: { hospitalId: { in: hospitals }, scope: 'FULL_RECORD' as const, revokedAt: null } } }] : []),
    ];
    const patients = await repo.patientsReachable({ AND: [nameFilter, { OR: routes }] }, hospitals);
    const isLive = (e: { status: string; closedAt: Date | null }) => e.status !== 'CLOSED' || (!!e.closedAt && e.closedAt >= windowStart);
    return patients
      .map((p) => {
        const mine = p.patientEncounters.filter((e) => e.doctorId === auth.userId && !leftHospital(e.hospitalId));
        const basis = mine.some(isLive)
          ? ('TREATING_DOCTOR' as const)
          : p.patientEncounters.some((e) => isLive(e) && !!e.hospitalId && scope.active.includes(e.hospitalId))
            ? ('CARE_TEAM' as const)
            : ('HOSPITAL_CONSENT' as const);
        const last = (mine[0] ?? p.patientEncounters[0]) || null;
        return {
          id: p.id,
          firstName: p.firstName,
          lastName: p.lastName,
          ageYears: ageInYears(p.patientProfile?.dateOfBirth),
          sex: p.patientProfile?.sex ?? null,
          basis,
          lastSeenAt: last?.createdAt.toISOString() ?? null,
          lastTriageLevel: last?.triageLevel ?? null,
          consultations: p.patientEncounters.length,
        };
      })
      .sort((a, b) => (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''));
  },

  /** The full record: profile, every consultation (any hospital) with handover note and triage, prescriptions, appointments. */
  async record(auth: AuthContext, patientId: string) {
    const access = await patientAccess(auth, patientId);
    if (!access) throw notFound('Patient');
    const user = await repo.patientWithProfile(patientId);
    if (!user) throw notFound('Patient');
    const [encounters, prescriptions, appointments] = await repo.patientHistory(patientId);
    return {
      access,
      view: {
        patient: toPersonDto(user),
        basis: access.basis,
        basisLabel: BASIS_LABEL[access.basis],
        accessUntil: access.until?.toISOString() ?? null,
        profile: user.patientProfile ? toPatientProfileDto(user.patientProfile) : null,
        encounters: encounters.map((e) => ({
          ...toEncounterSummary(e),
          summary: e.summaries[0] ? decryptJson<ClinicalSummaryContent>(e.summaries[0].contentEnc) : null,
          summaryApproved: !!e.summaries[0]?.approvedAt,
          triage: e.triages.map(toTriageDto),
        })),
        prescriptions: prescriptions.map(toPrescriptionDto),
        appointments: appointments.map((a) => ({ id: a.id, startsAt: a.startsAt.toISOString(), status: a.status, doctorName: `Dr ${a.doctor.firstName} ${a.doctor.lastName}`, reason: a.reason })),
      },
    };
  },

  /** "My patients", recorded in the audit trail (the list itself reveals who is under care). */
  async listPatients(auth: AuthContext, meta: RequestMeta, q?: string) {
    const list = await this.myPatients(auth, q);
    await audit(meta, { action: 'patients.list', resourceType: 'patient', metadata: { count: list.length, q: q ?? null } });
    return list;
  },

  /** Open a patient's full record, recording the legal basis for access. */
  async openRecord(auth: AuthContext, meta: RequestMeta, patientId: string) {
    const { access, view } = await this.record(auth, patientId);
    await audit(meta, { action: 'patient.record.read', resourceType: 'patient', resourceId: patientId, patientId, metadata: { basis: access.basis, accessUntil: access.until?.toISOString() ?? null } });
    return view;
  },
};
