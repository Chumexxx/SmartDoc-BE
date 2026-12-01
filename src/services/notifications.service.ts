import type { Prisma } from '@prisma/client';
import { emitToUser } from '../realtime/socket.js';
import { sendSms } from '../integrations/sms.js';
import { sendExpoPush, type PushMessage } from '../integrations/expo-push.js';
import { notificationsRepository as repo } from '../repositories/notifications.repository.js';
import { toNotificationDto } from '../dtos/notifications.dto.js';

export type NotificationInput = PushMessage;

/** In-app notification + realtime event + push, and optionally SMS for critical alerts. */
export async function notify(userIds: string[], n: NotificationInput, opts: { urgent?: boolean; sms?: boolean } = {}) {
  const unique = [...new Set(userIds)];
  if (!unique.length) return;
  await repo.createMany(unique.map((userId) => ({ userId, type: n.type, title: n.title, body: n.body, data: (n.data ?? {}) as Prisma.InputJsonValue })));
  for (const id of unique) emitToUser(id, 'notification:new', { type: n.type, title: n.title, body: n.body, data: n.data ?? {} });

  await sendExpoPush((await repo.mobileTokens(unique)).map((d) => d.token), n, !!opts.urgent);

  if (opts.sms) {
    const users = await repo.phones(unique);
    await Promise.all(users.map((u) => sendSms(u.phone!, `SmartDoc: ${n.title}. Open the app now.`)));
  }
}

/** The signed-in user's own notifications and push devices. */
export const notificationsService = {
  async list(userId: string, unreadOnly: boolean, page: { page: number; pageSize: number }) {
    const [items, unreadCount] = await Promise.all([repo.list(userId, unreadOnly, { skip: (page.page - 1) * page.pageSize, take: page.pageSize }), repo.countUnread(userId)]);
    return { unreadCount, items: items.map(toNotificationDto) };
  },
  async markRead(userId: string, ids?: string[]) {
    await repo.markRead(userId, ids);
    return { ok: true as const };
  },
  async registerDevice(userId: string, token: string, platform: 'ios' | 'android' | 'web') {
    await repo.registerDevice(userId, token, platform);
    return { ok: true as const };
  },
  async removeDevice(userId: string, token: string) {
    await repo.removeDevice(userId, token);
  },
};
