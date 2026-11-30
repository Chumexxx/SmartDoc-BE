import type { Prisma } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { profileInclude } from './patient.dto.js';

/** Data access for a patient's medical profile and history. */
export const patientsRepository = {
  /** The profile, created empty on first use. */
  getOrCreate: (userId: string) => prisma.patientProfile.upsert({ where: { userId }, update: {}, create: { userId }, include: profileInclude }),
  upsert: (userId: string, data: Prisma.PatientProfileUncheckedUpdateInput) =>
    prisma.patientProfile.upsert({ where: { userId }, update: data, create: { ...(data as Prisma.PatientProfileUncheckedCreateInput), userId }, include: profileInclude }),
  isVerifiedHospital: async (id: string) => !!(await prisma.hospital.findFirst({ where: { id, verificationStatus: 'VERIFIED' }, select: { id: true } })),

  addAllergy: (patientId: string, b: { substance: string; reaction?: string; severity?: string }) => prisma.allergy.create({ data: { patientId, ...b } }),
  addMedication: (patientId: string, b: { name: string; dose?: string; frequency?: string }) => prisma.medication.create({ data: { patientId, ...b } }),
  addCondition: (patientId: string, b: { name: string; diagnosedAt?: string; notes?: string }) =>
    prisma.condition.create({ data: { patientId, name: b.name, notes: b.notes, diagnosedAt: b.diagnosedAt ? new Date(b.diagnosedAt) : undefined } }),

  removeAllergy: (patientId: string, id: string) => prisma.allergy.deleteMany({ where: { id, patientId } }),
  /** Medicines are kept for the record but marked inactive. */
  stopMedication: (patientId: string, id: string) => prisma.medication.updateMany({ where: { id, patientId }, data: { active: false } }),
  removeCondition: (patientId: string, id: string) => prisma.condition.deleteMany({ where: { id, patientId } }),
};
