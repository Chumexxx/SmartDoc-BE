import { SLA_MINUTES } from '../triage/triage.model.js';

/**
 * The single source of truth for every "needs attention" threshold on the admin console. The queue, its
 * ageing badges and the analytics all read from here, so no two screens can disagree.
 */
export const ADMIN_SLA = {
  /** A newly registered hospital should be reviewed within this many hours. */
  hospitalReviewHours: 48,
  /** A doctor's MDCN licence should be checked within this many hours of them joining. */
  doctorLicenceReviewHours: 24,
  /** Minutes a doctor has to accept a case, by triage level (same values the escalation job uses). */
  handoffMinutes: SLA_MINUTES,
  /** A badge turns "due soon" when this fraction of the window has passed. */
  dueSoonFraction: 0.75,
} as const;

export type SlaState = 'ok' | 'due_soon' | 'breached';
export function slaState(startedAt: Date, windowMs: number, now = Date.now()): { state: SlaState; ageHours: number; dueAt: string } {
  const age = now - startedAt.getTime();
  const state: SlaState = age >= windowMs ? 'breached' : age >= windowMs * ADMIN_SLA.dueSoonFraction ? 'due_soon' : 'ok';
  return { state, ageHours: Math.round((age / 3600_000) * 10) / 10, dueAt: new Date(startedAt.getTime() + windowMs).toISOString() };
}
