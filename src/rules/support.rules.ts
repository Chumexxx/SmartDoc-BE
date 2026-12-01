import type { SupportCategory, SupportPriority } from '@prisma/client';
import { EMERGENCY_KEYWORDS, HIGH_CATEGORIES, HIGH_KEYWORDS, URGENT_KEYWORDS } from '../config/support.config.js';

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whole word/phrase match, or word-prefix match for entries ending in `*`. Case-insensitive. */
export function matchesAny(text: string, keywords: readonly string[]): boolean {
  const t = text.toLowerCase().replace(/[’‘]/g, "'");
  return keywords.some((k) => {
    const prefix = k.endsWith('*');
    const word = escape(prefix ? k.slice(0, -1) : k);
    return new RegExp(`(^|[^a-z0-9])${word}${prefix ? '' : '(?![a-z0-9])'}`, 'i').test(t);
  });
}

export const looksLikeEmergency = (text: string) => matchesAny(text, EMERGENCY_KEYWORDS);

/** The automatic priority for a new request. Never lowers anything; the strongest rule wins. */
export function autoPriority(category: SupportCategory, text: string): SupportPriority {
  if (looksLikeEmergency(text) || matchesAny(text, URGENT_KEYWORDS)) return 'URGENT';
  if (HIGH_CATEGORIES.includes(category) || matchesAny(text, HIGH_KEYWORDS)) return 'HIGH';
  if (category === 'FEEDBACK') return 'LOW';
  return 'NORMAL';
}

const REMOVED = '[removed]';
// 13–19 digits, optionally grouped by spaces or dashes.
const CARD = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;
const CVV = /\b(cvv2?|cvc2?|security\s+code)\b(\s*(?:is|was|:|=|-)?\s*)\d{3,4}\b/gi;
const SECRET = /\b(pass(?:word|code|wd)|pwd|pin|otp|one[- ]time\s+(?:code|password)|recovery\s+code|verification\s+code)\b(\s*(?:is|was|=|:|-)\s*)(\S+)/gi;

/**
 * Strip what must never sit in a support ticket: card numbers, CVVs, and passwords / PINs / one-time or recovery
 * codes people paste in. Errs on the side of removing too much. Staff never ask for these.
 */
export function redactSensitive(text: string): string {
  return text
    .replace(CARD, REMOVED)
    .replace(CVV, (_m, label: string, sep: string) => `${label}${sep}${REMOVED}`)
    .replace(SECRET, (_m, label: string, sep: string) => `${label}${sep}${REMOVED}`);
}

/** Fill {{first_name}}, {{reference}}, {{agent_name}}; unknown placeholders are left as they are. */
export function renderTemplate(body: string, vars: { first_name?: string | null; reference?: string; agent_name?: string }) {
  return body.replace(/\{\{\s*(first_name|reference|agent_name)\s*\}\}/g, (_m, key: keyof typeof vars) => {
    const v = vars[key];
    return v ? String(v) : key === 'first_name' ? 'there' : '';
  });
}
