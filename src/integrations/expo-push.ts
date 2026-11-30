import { env } from '../config/env.js';
import { logger } from '../core/logging/logger.js';

/** Expo push service: delivers to both iOS and Android tokens issued by expo-notifications. */
export interface PushMessage {
  type: string;
  title: string;
  /** Shown on lock screens: must never contain clinical details. */
  body: string;
  data?: Record<string, string>;
}

/** Captured instead of sent while testing. */
export const sentPushes: { to: string; title: string }[] = [];

export async function sendExpoPush(tokens: string[], n: PushMessage, urgent: boolean) {
  if (!tokens.length) return;
  if (env.isTest) {
    sentPushes.push(...tokens.map((to) => ({ to, title: n.title })));
    return;
  }
  try {
    const res = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(
        tokens.map((to) => ({
          to,
          title: n.title,
          body: n.body,
          data: { type: n.type, ...n.data },
          sound: 'default',
          priority: urgent ? 'high' : 'default',
          channelId: urgent ? 'urgent' : 'default',
        })),
      ),
    });
    if (!res.ok) logger.warn({ status: res.status }, 'Push send failed');
  } catch (err) {
    logger.warn({ err }, 'Push send failed');
  }
}
