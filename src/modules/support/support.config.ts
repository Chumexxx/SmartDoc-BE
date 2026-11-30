import type { SupportCategory, SupportPriority } from '@prisma/client';

/**
 * Every support vocabulary and tunable in one place. Keyword lists are plain data (no ML) so staff and developers
 * can read and change them; the functions that use them are pure and unit-tested.
 */

export const SUPPORT_CATEGORIES: Record<SupportCategory, { label: string; hint: string; context: ('consultation' | 'payment')[] }> = {
  CONSULTATION: { label: 'A consultation', hint: 'Something about a health check or a consultation with a doctor', context: ['consultation'] },
  PAYMENT: { label: 'Payment', hint: 'A payment that failed, was charged twice, or you were unsure about', context: ['payment', 'consultation'] },
  REFUND: { label: 'Refund', hint: 'You paid but did not get the consultation', context: ['payment', 'consultation'] },
  ACCOUNT: { label: 'My account', hint: 'Signing in, email, phone, profile or deleting your account', context: [] },
  SECURITY: { label: 'Security', hint: 'Two-step verification, a lost phone, or activity you don’t recognise', context: [] },
  PRIVACY: { label: 'Privacy and my data', hint: 'Who saw your record, your data, or a data-protection (NDPA) request', context: [] },
  DOCTOR_CONDUCT: { label: 'A doctor’s conduct', hint: 'Report how a doctor treated you', context: ['consultation'] },
  HOSPITAL: { label: 'Hospital account', hint: 'For hospitals: settings, doctors, invitations, fees', context: [] },
  VERIFICATION: { label: 'Verification', hint: 'Hospital registration or MDCN licence checks', context: [] },
  TECHNICAL: { label: 'Something isn’t working', hint: 'An error, a crash, calls or uploads failing', context: [] },
  FEEDBACK: { label: 'Feedback or a suggestion', hint: 'Tell us what would make SmartDoc better', context: [] },
  OTHER: { label: 'Something else', hint: 'Anything not listed', context: [] },
};

/** First response and resolution targets in hours, by priority. Also read by the admin SLA badges and metrics. */
export const SUPPORT_SLA_HOURS: Record<SupportPriority, { firstResponse: number; resolution: number }> = {
  URGENT: { firstResponse: 1, resolution: 24 },
  HIGH: { firstResponse: 4, resolution: 48 },
  NORMAL: { firstResponse: 24, resolution: 72 },
  LOW: { firstResponse: 48, resolution: 120 },
};

export const REOPEN_WINDOW_DAYS = 14;
export const MAX_REOPENS = 2;
/** Waiting on the requester this long with no reply: resolved automatically (they can still reply to reopen). */
export const AUTO_RESOLVE_WAITING_DAYS = 7;
/** Resolved this long: closed for good (a new request is needed after that). */
export const AUTO_CLOSE_RESOLVED_DAYS = REOPEN_WINDOW_DAYS;
export const MAX_ATTACHMENTS_PER_MESSAGE = 3;
export const ATTACHMENT_MAX_MB = 10;
export const MESSAGE_MAX = 5000;

// ─── Automatic priority (applied once, at creation; staff can always change it) ─────────────────────────────

// An entry ending in `*` matches any word starting with it ("harass*" → harassed); otherwise whole words/phrases only.
export const URGENT_KEYWORDS = [
  'hacked', 'hack*', 'someone else accessed', 'not me', 'data breach', 'leaked', 'stolen phone', 'identity theft',
  'impersonat*', 'blackmail*', 'threat*', 'sexual*', 'assault*',
];
export const HIGH_KEYWORDS = [
  'charged twice', 'double charge*', 'debited', 'deducted', 'money taken', 'refund*', 'no doctor', 'never joined',
  'locked out', 'can\'t sign in', 'cannot sign in', 'can\'t log in', 'harass*', 'abus*', 'rude', 'inappropriate',
  'unprofessional', 'wrong medicine', 'wrong prescription', 'misdiagnos*', 'privacy', 'my record', 'delete my data',
];
/** Categories that start at HIGH regardless of the text. */
export const HIGH_CATEGORIES: SupportCategory[] = ['SECURITY', 'DOCTOR_CONDUCT', 'REFUND'];

/**
 * Support is not for medical emergencies. When a request sounds like one, the requester is told straight away to call
 * 112 or start a health check (which pages on-duty doctors), and the ticket is marked urgent for staff.
 */
export const EMERGENCY_KEYWORDS = [
  'chest pain', 'can\'t breathe', 'cannot breathe', 'not breathing', 'unconscious', 'fainted', 'seizure*', 'convuls*',
  'bleeding heavily', 'heavy bleeding', 'stroke', 'overdose*', 'suicid*', 'kill myself', 'end my life', 'poison*',
  'emergency',
];
export const EMERGENCY_NOTICE =
  'If you or someone with you is in danger or seriously unwell, call 112 now or go to the nearest emergency department. ' +
  'Support can’t give medical help. For a doctor, start a health check in the app: urgent cases go straight to on-duty doctors.';

/** Public contact details (shown on the contact page and in emails). */
export const SUPPORT_CONTACT = {
  email: 'support@smartdoc.ng',
  phone: '+234 201 330 0000',
  whatsapp: '+234 901 330 0000',
  hours: 'Monday to Saturday, 8am to 8pm (Lagos time). Urgent account and security issues are watched around the clock.',
  address: 'SmartDoc Health, Lagos, Nigeria',
  dataProtectionEmail: 'privacy@smartdoc.ng',
};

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
