import { z } from 'zod';
import type { Allergy, Condition, Medication, PatientProfile } from '@prisma/client';
import { decryptNullable, encryptNullable } from '../../core/security/crypto.js';

export const sexEnum = z.enum(['MALE', 'FEMALE', 'INTERSEX', 'UNDISCLOSED']);
export const genotypeEnum = z.enum(['AA', 'AS', 'AC', 'SS', 'SC', 'UNKNOWN']);
export const bloodGroupEnum = z.enum(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']);

const allergyDto = z.object({ id: z.string(), substance: z.string(), reaction: z.string().nullable(), severity: z.string().nullable() });
const medicationDto = z.object({ id: z.string(), name: z.string(), dose: z.string().nullable(), frequency: z.string().nullable(), active: z.boolean() });
const conditionDto = z.object({ id: z.string(), name: z.string(), diagnosedAt: z.string().nullable(), notes: z.string().nullable() });

export const patientProfileDto = z.object({
  dateOfBirth: z.string().nullable(),
  ageYears: z.number().nullable(),
  sex: sexEnum.nullable(),
  bloodGroup: z.string().nullable(),
  genotype: genotypeEnum.nullable(),
  heightCm: z.number().nullable(),
  weightKg: z.number().nullable(),
  address: z.string().nullable(),
  state: z.string().nullable(),
  lga: z.string().nullable(),
  emergencyContactName: z.string().nullable(),
  emergencyContactPhone: z.string().nullable(),
  emergencyContactRelation: z.string().nullable(),
  insuranceProvider: z.string().nullable(),
  insuranceNumber: z.string().nullable(),
  preferredHospitalId: z.string().nullable(),
  allergies: z.array(allergyDto),
  medications: z.array(medicationDto),
  conditions: z.array(conditionDto),
});
export type PatientProfileDto = z.input<typeof patientProfileDto>;

export const patientProfileUpdate = z
  .object({
    dateOfBirth: z.iso.date().refine((d) => new Date(d) <= new Date(), 'Date of birth cannot be in the future'),
    sex: sexEnum,
    bloodGroup: bloodGroupEnum,
    genotype: genotypeEnum,
    heightCm: z.number().int().min(30).max(260),
    weightKg: z.number().min(1).max(400),
    address: z.string().trim().max(300),
    state: z.string().trim().max(100),
    lga: z.string().trim().max(100),
    emergencyContactName: z.string().trim().max(200),
    emergencyContactPhone: z.string().trim().max(20),
    emergencyContactRelation: z.string().trim().max(50),
    insuranceProvider: z.string().trim().max(100),
    insuranceNumber: z.string().trim().max(100),
    preferredHospitalId: z.uuid().nullable(),
  })
  .partial()
  .strict();

export function ageFrom(dob: Date | null | undefined): number | null {
  if (!dob) return null;
  const now = new Date();
  let age = now.getFullYear() - dob.getFullYear();
  const m = now.getMonth() - dob.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < dob.getDate())) age--;
  return age;
}

export function toPatientProfileDto(
  p: PatientProfile & { allergies: Allergy[]; medications: Medication[]; conditions: Condition[] },
): PatientProfileDto {
  return {
    dateOfBirth: p.dateOfBirth?.toISOString().slice(0, 10) ?? null,
    ageYears: ageFrom(p.dateOfBirth),
    sex: p.sex,
    bloodGroup: p.bloodGroup,
    genotype: p.genotype,
    heightCm: p.heightCm,
    weightKg: p.weightKg ? Number(p.weightKg) : null,
    address: decryptNullable(p.addressEnc),
    state: p.state,
    lga: p.lga,
    emergencyContactName: p.emergencyContactName,
    emergencyContactPhone: decryptNullable(p.emergencyContactPhoneEnc),
    emergencyContactRelation: p.emergencyContactRelation,
    insuranceProvider: p.insuranceProvider,
    insuranceNumber: decryptNullable(p.insuranceNumberEnc),
    preferredHospitalId: p.preferredHospitalId,
    allergies: p.allergies.map((a) => ({ id: a.id, substance: a.substance, reaction: a.reaction, severity: a.severity })),
    medications: p.medications.map((m) => ({ id: m.id, name: m.name, dose: m.dose, frequency: m.frequency, active: m.active })),
    conditions: p.conditions.map((c) => ({
      id: c.id,
      name: c.name,
      diagnosedAt: c.diagnosedAt?.toISOString().slice(0, 10) ?? null,
      notes: c.notes,
    })),
  };
}

export function toProfileWrite(u: z.output<typeof patientProfileUpdate>) {
  const { address, emergencyContactPhone, insuranceNumber, dateOfBirth, ...rest } = u;
  return {
    ...rest,
    ...(dateOfBirth !== undefined ? { dateOfBirth: new Date(dateOfBirth) } : {}),
    ...(address !== undefined ? { addressEnc: encryptNullable(address) } : {}),
    ...(emergencyContactPhone !== undefined ? { emergencyContactPhoneEnc: encryptNullable(emergencyContactPhone) } : {}),
    ...(insuranceNumber !== undefined ? { insuranceNumberEnc: encryptNullable(insuranceNumber) } : {}),
  };
}

export const profileInclude = { allergies: true, medications: { where: { active: true } }, conditions: true } as const;

// ─── Contracts ─────────────────────────────────────────────────────────────

/** Allergies, medicines and conditions share one add/remove shape. */
export const historyBodies = {
  allergies: z.object({ substance: z.string().trim().min(1).max(100), reaction: z.string().trim().max(200).optional(), severity: z.enum(['mild', 'moderate', 'severe']).optional() }).strict(),
  medications: z.object({ name: z.string().trim().min(1).max(100), dose: z.string().trim().max(100).optional(), frequency: z.string().trim().max(100).optional() }).strict(),
  conditions: z.object({ name: z.string().trim().min(1).max(150), diagnosedAt: z.iso.date().optional(), notes: z.string().trim().max(500).optional() }).strict(),
} as const;
export type HistoryKind = keyof typeof historyBodies;

export const getProfile = { response: patientProfileDto };
export const updateProfile = { body: patientProfileUpdate, response: patientProfileDto };
export const addHistory = <K extends HistoryKind>(kind: K) => ({ body: historyBodies[kind], response: z.object({ id: z.string() }) });
export const removeHistory = { params: z.object({ id: z.uuid() }) };
