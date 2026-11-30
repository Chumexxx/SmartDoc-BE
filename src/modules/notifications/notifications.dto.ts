import { z } from 'zod';
import type { Notification } from '@prisma/client';

export const notificationDto = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string(),
  body: z.string(),
  data: z.unknown().nullable(),
  readAt: z.string().nullable(),
  createdAt: z.string(),
});
export const toNotificationDto = (n: Notification) => ({ ...n, data: n.data ?? null, readAt: n.readAt?.toISOString() ?? null, createdAt: n.createdAt.toISOString() });

const ok = z.object({ ok: z.literal(true) });

// ─── Contracts ─────────────────────────────────────────────────────────────

export const registerDevice = { body: z.object({ token: z.string().min(10).max(500), platform: z.enum(['ios', 'android', 'web']) }).strict(), response: ok };
export const removeDevice = { params: z.object({ token: z.string().min(10).max(500) }) };
export const listNotifications = {
  query: z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20), unreadOnly: z.coerce.boolean().default(false) }),
  response: z.object({ items: z.array(notificationDto), unreadCount: z.number() }),
};
export const markNotificationsRead = { body: z.object({ ids: z.array(z.uuid()).max(200).optional() }).strict(), response: ok };
