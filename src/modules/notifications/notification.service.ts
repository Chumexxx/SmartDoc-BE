import type { Prisma } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { logger } from '../../core/logging/logger.js';
import { env } from '../../config/env.js';
import { emitToUser } from '../../realtime/socket.js';
import { sendSms } from '../../integrations/sms.js';

export interface NotificationInput {
  type: string;
  title: string;
  /** Shown on lock screens: must never contain clinical details. */
  body: string;
  data?: Record<string, string>;
}

export const sentPushes: { to: string; title: string }[] = [];

/** Expo push service — delivers to both iOS and Android tokens issued by expo-notifications. */
async function sendExpoPush(tokens: string[], n: NotificationInput, urgent: boolean) {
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

/** In-app notification + realtime event + push, and optionally SMS for critical alerts. */
export async function notify(userIds: string[], n: NotificationInput, opts: { urgent?: boolean; sms?: boolean } = {}) {
  const unique = [...new Set(userIds)];
  if (!unique.length) return;
  await prisma.notification.createMany({
    data: unique.map((userId) => ({ userId, type: n.type, title: n.title, body: n.body, data: (n.data ?? {}) as Prisma.InputJsonValue })),
  });
  for (const id of unique) emitToUser(id, 'notification:new', { type: n.type, title: n.title, body: n.body, data: n.data ?? {} });

  const devices = await prisma.deviceToken.findMany({ where: { userId: { in: unique }, platform: { in: ['ios', 'android'] } } });
  await sendExpoPush(devices.map((d) => d.token), n, !!opts.urgent);

  if (opts.sms) {
    const users = await prisma.user.findMany({ where: { id: { in: unique }, phone: { not: null } }, select: { phone: true } });
    await Promise.all(users.map((u) => sendSms(u.phone!, `SmartDoc: ${n.title}. Open the app now.`)));
  }
}
