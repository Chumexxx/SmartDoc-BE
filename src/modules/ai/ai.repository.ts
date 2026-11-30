import type { Prisma, TriageLevel } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';

/** Data the assistant reads and writes: the patient's profile, the conversation, triage assessments, handover notes. */
export const aiRepository = {
  patientProfile: (patientId: string) =>
    prisma.patientProfile.findUnique({ where: { userId: patientId }, include: { allergies: true, medications: { where: { active: true } }, conditions: true } }),
  conversation: (encounterId: string) => prisma.message.findMany({ where: { encounterId }, orderBy: { createdAt: 'asc' }, take: 200 }),
  encounter: (id: string) => prisma.encounter.findUniqueOrThrow({ where: { id } }),
  updateEncounter: (id: string, data: Prisma.EncounterUpdateInput) => prisma.encounter.update({ where: { id }, data }),
  addTriage: (data: { encounterId: string; level: TriageLevel; redFlags: string[]; rationale: string; source: string; modelVersion?: string }) => prisma.triageAssessment.create({ data }),
  addSummary: (data: { encounterId: string; contentEnc: string; modelVersion: string }) => prisma.clinicalSummary.create({ data }),
};
