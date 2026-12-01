import type { HelpArticle } from '@prisma/client';

/** Help-centre sections, in display order. */
export const HELP_CATEGORIES = [
  { key: 'getting-started', label: 'Getting started', description: 'Creating an account and finding your way around' },
  { key: 'health-checks', label: 'Health checks and triage', description: 'How the assistant works and what the colours mean' },
  { key: 'consultations', label: 'Consultations with doctors', description: 'Chat, calls, voice notes, prescriptions and follow-ups' },
  { key: 'payments', label: 'Payments and refunds', description: 'Fees, failed payments and refunds' },
  { key: 'account-security', label: 'Account and security', description: 'Signing in, passwords and two-step verification' },
  { key: 'privacy', label: 'Privacy and your data', description: 'Who can see your record, consent and your rights' },
  { key: 'doctors', label: 'For doctors', description: 'Duty, the queue, records and moving between hospitals' },
  { key: 'hospitals', label: 'For hospitals', description: 'Registration, doctors, monitoring and settings' },
] as const;
export type HelpCategoryKey = (typeof HELP_CATEGORIES)[number]['key'];

export const HELP_AUDIENCES = ['EVERYONE', 'PATIENT', 'DOCTOR', 'HOSPITAL'] as const;
export type HelpAudience = (typeof HELP_AUDIENCES)[number];

/** Articles shown to an audience: everyone's articles plus the audience's own. */
export const audienceFilter = (audience?: HelpAudience) => (audience && audience !== 'EVERYONE' ? { audiences: { hasSome: ['EVERYONE', audience] as HelpAudience[] } } : {});

export const helpfulPct = (a: Pick<HelpArticle, 'helpfulYes' | 'helpfulNo'>) => (a.helpfulYes + a.helpfulNo ? Math.round((a.helpfulYes / (a.helpfulYes + a.helpfulNo)) * 100) : null);
