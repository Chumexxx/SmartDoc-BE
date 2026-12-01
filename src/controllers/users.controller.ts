import type { CtxOf } from '../models/handler-context.model.js';
import { sendJsonDownload } from '../utils/http-response.js';
import { usersService as svc } from '../services/users.service.js';
import type { accessLog, deleteAccount, deletionPreviewContract, exportData, getMe, grantConsent, listConsents, revokeConsent, updateMe } from '../dtos/users.dto.js';

/** The signed-in user's own account. */
export const usersController = {
  me: ({ auth }: CtxOf<typeof getMe>) => svc.profile(auth.userId),
  update: ({ auth, meta, body }: CtxOf<typeof updateMe>) => svc.update(meta, auth.userId, body),
  consents: ({ auth }: CtxOf<typeof listConsents>) => svc.consents(auth.userId),
  grantConsent: ({ auth, meta, body }: CtxOf<typeof grantConsent>) => svc.grantConsent(meta, auth.userId, body.hospitalId, body.scope),
  revokeConsent: ({ auth, meta, params }: CtxOf<typeof revokeConsent>) => svc.revokeConsent(meta, auth.userId, params.id),
  accessLog: ({ auth, query }: CtxOf<typeof accessLog>) => svc.accessLog(auth.userId, query),
  exportData: async ({ auth, meta, res }: CtxOf<typeof exportData>) => sendJsonDownload(res, 'smartdoc-my-data.json', await svc.exportData(meta, auth.userId)),
  deletionPreview: ({ auth }: CtxOf<typeof deletionPreviewContract>) => svc.deletionPreview(auth.userId),
  deleteAccount: ({ auth, meta, body }: CtxOf<typeof deleteAccount>) => svc.deleteAccount(meta, auth.userId, body),
};
