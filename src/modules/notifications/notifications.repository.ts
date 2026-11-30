import type { Prisma } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';

/** Data access for in-app notifications and push device tokens. */
export const notificationsRepository = {
  createMany: (rows: Prisma.NotificationCreateManyInput[]) => prisma.notification.createMany({ data: rows }),
  list: (userId: string, unreadOnly: boolean, page: { skip: number; take: number }) =>
    prisma.notification.findMany({ where: { userId, ...(unreadOnly ? { readAt: null } : {}) }, orderBy: { createdAt: 'desc' }, ...page }),
  countUnread: (userId: string) => prisma.notification.count({ where: { userId, readAt: null } }),
  markRead: (userId: string, ids?: string[]) => prisma.notification.updateMany({ where: { userId, readAt: null, ...(ids ? { id: { in: ids } } : {}) }, data: { readAt: new Date() } }),

  mobileTokens: (userIds: string[]) => prisma.deviceToken.findMany({ where: { userId: { in: userIds }, platform: { in: ['ios', 'android'] } } }),
  phones: (userIds: string[]) => prisma.user.findMany({ where: { id: { in: userIds }, phone: { not: null } }, select: { phone: true } }),
  registerDevice: (userId: string, token: string, platform: 'ios' | 'android' | 'web') =>
    prisma.deviceToken.upsert({ where: { token }, update: { userId, platform }, create: { userId, token, platform } }),
  removeDevice: (userId: string, token: string) => prisma.deviceToken.deleteMany({ where: { token, userId } }),
};
