import type { Prisma } from '@prisma/client';

/** A prescription with its items and the prescribing doctor. */
export const rxInclude = { items: true, doctor: { select: { id: true, firstName: true, lastName: true, role: true } } } as const satisfies Prisma.PrescriptionInclude;

/**
 * Why a clinician may open a patient's record (checked on every request, written to the audit trail, shown to the
 * patient). See core/access/policies.ts for the rules.
 */
export const BASIS_LABEL = {
  SELF: 'Your own record',
  TREATING_DOCTOR: 'You are this patient’s doctor',
  CARE_TEAM: 'The patient is under your hospital’s care',
  PENDING_CASE: 'This patient is waiting for a doctor and you can take the case',
  HOSPITAL_CONSENT: 'The patient shared their full record with your hospital',
} as const;
export type AccessBasis = keyof typeof BASIS_LABEL;

export const ageInYears = (dob: Date | null | undefined, now = Date.now()) => (dob ? Math.floor((now - dob.getTime()) / (365.25 * 86400_000)) : null);
