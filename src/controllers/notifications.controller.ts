import type { CtxOf, ResOf } from '../routes/define-route.js';
import { notificationsService as svc } from '../services/notifications.service.js';
import { toNotificationDto, type listNotifications, type markNotificationsRead, type registerDevice, type removeDevice } from '../dtos/notifications.dto.js';

export const notificationsController = {
  async registerDevice({ auth, body }: CtxOf<typeof registerDevice>): Promise<ResOf<typeof registerDevice>> {
    await svc.registerDevice(auth.userId, body.token, body.platform);
    return { ok: true };
  },
  async removeDevice({ auth, params }: CtxOf<typeof removeDevice>) {
    await svc.removeDevice(auth.userId, params.token);
  },
  async list({ auth, query }: CtxOf<typeof listNotifications>): Promise<ResOf<typeof listNotifications>> {
    const { items, unreadCount } = await svc.list(auth.userId, query.unreadOnly, query);
    return { unreadCount, items: items.map(toNotificationDto) };
  },
  async markRead({ auth, body }: CtxOf<typeof markNotificationsRead>): Promise<ResOf<typeof markNotificationsRead>> {
    await svc.markRead(auth.userId, body.ids);
    return { ok: true };
  },
};
