import type { CtxOf } from '../models/handler-context.model.js';
import { notificationsService as svc } from '../services/notifications.service.js';
import type { listNotifications, markNotificationsRead, registerDevice, removeDevice } from '../dtos/notifications.dto.js';

export const notificationsController = {
  registerDevice: ({ auth, body }: CtxOf<typeof registerDevice>) => svc.registerDevice(auth.userId, body.token, body.platform),
  removeDevice: ({ auth, params }: CtxOf<typeof removeDevice>) => svc.removeDevice(auth.userId, params.token),
  list: ({ auth, query }: CtxOf<typeof listNotifications>) => svc.list(auth.userId, query.unreadOnly, query),
  markRead: ({ auth, body }: CtxOf<typeof markNotificationsRead>) => svc.markRead(auth.userId, body.ids),
};
