import { env } from '../config/env.js';
import { logger } from '../core/logging/logger.js';

export const sentSms: { to: string; text: string }[] = [];

/**
 * SMS is the fallback channel for critical alerts (e.g. a RED triage paging on-duty doctors) when
 * push delivery is unreliable. Messages must never contain clinical details — only a prompt to open the app.
 */
export async function sendSms(to: string, text: string) {
  if (env.isTest) {
    sentSms.push({ to, text });
    return;
  }
  if (env.SMS_PROVIDER === 'console' || !env.TERMII_API_KEY) {
    logger.info({ to }, `[dev sms] ${text}`);
    return;
  }
  const res = await fetch('https://api.ng.termii.com/api/sms/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: env.TERMII_API_KEY,
      to: to.replace(/^\+/, ''),
      from: env.TERMII_SENDER_ID,
      sms: text,
      type: 'plain',
      channel: 'dnd', // delivers to DND-registered Nigerian numbers (transactional route)
    }),
  });
  if (!res.ok) logger.warn({ status: res.status }, 'SMS send failed');
}
