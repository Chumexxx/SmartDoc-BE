import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { notificationsController as c } from '../controllers/notifications.controller.js';
import { listNotifications, markNotificationsRead, registerDevice, removeDevice } from '../dtos/notifications.dto.js';

/** The signed-in user's notifications and push devices, served under /me. */
export const notificationsRouter = Router();
const M = '/me';
const tags = ['Me'];

defineRoute(notificationsRouter, M, {
  ...registerDevice,
  method: 'post',
  path: '/devices',
  tags,
  allowWithoutMfa: true,
  permissions: ['devices:manage:self'],
  summary: 'Register a device for push notifications',
  handler: c.registerDevice,
});

defineRoute(notificationsRouter, M, {
  ...removeDevice,
  method: 'delete',
  path: '/devices/:token',
  tags,
  allowWithoutMfa: true,
  permissions: ['devices:manage:self'],
  summary: 'Stop push notifications to a device',
  handler: c.removeDevice,
});

defineRoute(notificationsRouter, M, {
  ...listNotifications,
  method: 'get',
  path: '/notifications',
  tags,
  permissions: ['notifications:read:self'],
  summary: 'Your notifications',
  handler: c.list,
});

defineRoute(notificationsRouter, M, {
  ...markNotificationsRead,
  method: 'post',
  path: '/notifications/read',
  tags,
  permissions: ['notifications:read:self'],
  summary: 'Mark notifications as read (all if no ids given)',
  handler: c.markRead,
});
