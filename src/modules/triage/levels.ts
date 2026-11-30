import type { TriageLevel } from '@prisma/client';

/**
 * Levels follow the South African Triage Scale (SATS) colour bands, which are widely used in
 * African emergency care. SmartDoc maps them to how fast a doctor must pick the case up.
 */
export const SEVERITY: Record<TriageLevel, number> = { GREEN: 0, YELLOW: 1, ORANGE: 2, RED: 3 };

/** Minutes a doctor has to accept the handoff before it escalates. */
export const SLA_MINUTES: Record<TriageLevel, number> = { RED: 2, ORANGE: 10, YELLOW: 60, GREEN: 240 };

export const mostSevere = (...levels: (TriageLevel | null | undefined)[]): TriageLevel | null =>
  levels.reduce<TriageLevel | null>((acc, l) => (l && (!acc || SEVERITY[l] > SEVERITY[acc]) ? l : acc), null);

/** Levels at which SmartDoc hands the case to a doctor automatically. */
export const AUTO_HANDOFF: ReadonlySet<TriageLevel> = new Set<TriageLevel>(['RED', 'ORANGE', 'YELLOW']);
