import { forbidden, notFound } from '../errors/app-error.js';
import { decryptJson } from '../security/crypto.js';
import { hospitalIdsWhere, loadAccessibleEncounter } from '../security/policies.js';
import type { AuthContext } from '../middleware/auth.middleware.js';
import { emitToEncounter } from '../realtime/socket.js';
import { acceptHandoff } from './handoffs.service.js';
import { generateSummary } from './ai.service.js';
import type { ClinicalSummaryContent } from '../integrations/llm.client.js';
import { SEVERITY } from '../models/triage.model.js';
import { toTriageDto } from '../dtos/encounters.dto.js';
import { clinicalRepository as repo } from '../repositories/clinical.repository.js';
import { ageInYears } from '../models/clinical.model.js';
import type { RequestMeta } from '../models/request.model.js';
import { audit } from './audit.service.js';

/** A consultation opened from the clinical side: never for patients (they use the encounters endpoints). */
export async function loadClinicianEncounter(auth: AuthContext, id: string) {
  const e = await loadAccessibleEncounter(auth, id);
  if (auth.role === 'PATIENT') throw notFound('Consultation');
  return e;
}

async function summaryFor(encounterId: string) {
  const [s, triages] = await Promise.all([repo.latestSummary(encounterId), repo.triageHistory(encounterId)]);
  if (!s) return null;
  return {
    id: s.id,
    content: decryptJson<ClinicalSummaryContent>(s.contentEnc),
    modelVersion: s.modelVersion,
    approvedAt: s.approvedAt?.toISOString() ?? null,
    createdAt: s.createdAt.toISOString(),
    triageHistory: triages.map(toTriageDto),
  };
}

/** The doctor's queue and the case sheet: accept, handover note, triage override. */
export const clinicalService = {
  /** Cases this doctor can take (their hospitals' and the national pool), most urgent first. */
  async queue(doctorId: string) {
    if ((await repo.doctorProfile(doctorId))?.verificationStatus !== 'VERIFIED') return [];
    const myHospitals = await hospitalIdsWhere(doctorId, ['DOCTOR']);
    if (!myHospitals.length) return []; // doctors take cases through a hospital
    const now = Date.now();
    return (await repo.waitingHandoffs(myHospitals))
      .map((h) => ({
        encounterId: h.encounterId,
        handoffId: h.id,
        triageLevel: h.triageLevel,
        slaDeadline: h.slaDeadline.toISOString(),
        overdue: h.slaDeadline.getTime() < now,
        escalationCount: h.escalationCount,
        waitingSince: h.createdAt.toISOString(),
        chiefComplaint: h.encounter.chiefComplaint,
        title: h.encounter.title,
        language: h.encounter.language,
        patient: { firstName: h.encounter.patient.firstName, ageYears: ageInYears(h.encounter.patient.patientProfile?.dateOfBirth, now), sex: h.encounter.patient.patientProfile?.sex ?? null },
        targetedToMyHospital: !!h.targetHospitalId,
      }))
      .sort((a, b) => SEVERITY[b.triageLevel] - SEVERITY[a.triageLevel] || a.slaDeadline.localeCompare(b.slaDeadline));
  },

  async accept(meta: RequestMeta, doctorId: string, encounterId: string) {
    const result = await acceptHandoff(doctorId, encounterId);
    const e = await repo.encounter(encounterId);
    await audit(meta, { action: 'encounter.accept', resourceType: 'encounter', resourceId: encounterId, patientId: e.patientId });
    return result;
  },

  async summary(auth: AuthContext, meta: RequestMeta, encounterId: string, regenerate: boolean) {
    const e = await loadClinicianEncounter(auth, encounterId);
    if (regenerate || !(await repo.countSummaries(e.id))) await generateSummary(e.id).catch(() => null);
    const summary = await summaryFor(e.id);
    await audit(meta, { action: 'encounter.summary.read', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return summary;
  },

  async approveSummary(auth: AuthContext, meta: RequestMeta, encounterId: string, content: ClinicalSummaryContent) {
    const e = await loadClinicianEncounter(auth, encounterId);
    if (e.doctorId !== auth.userId) throw forbidden('Only the assigned doctor can approve the note');
    await repo.saveApprovedSummary(e.id, content, auth.userId);
    await audit(meta, { action: 'encounter.summary.approve', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return (await summaryFor(e.id))!;
  },

  async overrideTriage(auth: AuthContext, meta: RequestMeta, encounterId: string, level: 'RED' | 'ORANGE' | 'YELLOW' | 'GREEN', rationale: string) {
    const e = await loadClinicianEncounter(auth, encounterId);
    if (e.doctorId !== auth.userId) throw forbidden('Only the assigned doctor can change triage');
    await repo.overrideTriage(e.id, level, rationale, auth.userId);
    emitToEncounter(e.id, 'encounter:updated', { id: e.id, triageLevel: level });
    await audit(meta, { action: 'encounter.triage.override', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId, metadata: { level } });
    return { ok: true as const };
  },
};
