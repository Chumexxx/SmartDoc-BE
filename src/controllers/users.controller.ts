import type { CtxOf, ResOf } from '../routes/define-route.js';
import { audit } from '../services/audit.service.js';
import { usersService as svc } from '../services/users.service.js';
import {
  toMeDto,
  type accessLog,
  type deleteAccount,
  type deletionPreviewContract,
  type exportData,
  type getMe,
  type grantConsent,
  type listConsents,
  type revokeConsent,
  type updateMe,
} from '../dtos/users.dto.js';

export const usersController = {
  me: async ({ auth }: CtxOf<typeof getMe>): Promise<ResOf<typeof getMe>> => toMeDto(await svc.me(auth.userId)),

  async update({ auth, body, req }: CtxOf<typeof updateMe>): Promise<ResOf<typeof updateMe>> {
    const user = await svc.update(auth.userId, body);
    await audit(req, { action: 'user.update', resourceType: 'user', resourceId: auth.userId, metadata: { fields: Object.keys(body) } });
    return toMeDto(user);
  },

  async consents({ auth }: CtxOf<typeof listConsents>): Promise<ResOf<typeof listConsents>> {
    return (await svc.consents(auth.userId)).map((c) => ({
      id: c.id,
      hospitalId: c.hospitalId,
      hospitalName: c.hospital.name,
      scope: c.scope,
      grantedAt: c.grantedAt.toISOString(),
      revokedAt: c.revokedAt?.toISOString() ?? null,
    }));
  },

  async grantConsent({ auth, body, req }: CtxOf<typeof grantConsent>): Promise<ResOf<typeof grantConsent>> {
    const c = await svc.grantConsent(auth.userId, body.hospitalId, body.scope);
    await audit(req, { action: 'consent.grant', resourceType: 'consent', resourceId: c.id, patientId: auth.userId, metadata: { hospitalId: body.hospitalId, scope: body.scope } });
    return { id: c.id };
  },

  async revokeConsent({ auth, params, req }: CtxOf<typeof revokeConsent>) {
    await svc.revokeConsent(auth.userId, params.id);
    await audit(req, { action: 'consent.revoke', resourceType: 'consent', resourceId: params.id, patientId: auth.userId });
  },

  accessLog: ({ auth, query }: CtxOf<typeof accessLog>): Promise<ResOf<typeof accessLog>> => svc.accessLog(auth.userId, query),

  async exportData({ auth, req, res }: CtxOf<typeof exportData>) {
    const data = await svc.exportData(auth.userId);
    await audit(req, { action: 'data.export', resourceType: 'user', resourceId: auth.userId, patientId: auth.userId });
    res.setHeader('Content-Disposition', 'attachment; filename="smartdoc-my-data.json"');
    res.json(data);
  },

  deletionPreview: ({ auth }: CtxOf<typeof deletionPreviewContract>): Promise<ResOf<typeof deletionPreviewContract>> => svc.deletionPreview(auth.userId),

  async deleteAccount({ auth, body, req }: CtxOf<typeof deleteAccount>): Promise<ResOf<typeof deleteAccount>> {
    const { user, result } = await svc.deleteAccount(auth.userId, body);
    await audit(req, { action: 'data.delete', resourceType: 'user', resourceId: auth.userId, patientId: user.role === 'PATIENT' ? auth.userId : null, metadata: { role: user.role, ...result } });
    return { ok: true, ...result };
  },
};
