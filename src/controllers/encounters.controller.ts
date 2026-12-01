import type { CtxOf, ResOf } from '../routes/define-route.js';
import { audit } from '../services/audit.service.js';
import { encountersService as svc } from '../services/encounters.service.js';
import type { closeEncounter, getEncounter, listEncounters, listMessages, markRead, requestDoctorContract, sendAttachment, sendText, startEncounter } from '../dtos/encounters.dto.js';

/** HTTP layer for consultations. Every read of a consultation or its messages is recorded in the audit trail. */
export const encountersController = {
  async start({ auth, body, req }: CtxOf<typeof startEncounter>): Promise<ResOf<typeof startEncounter>> {
    const e = await svc.start(auth.userId, body);
    await audit(req, { action: 'encounter.create', resourceType: 'encounter', resourceId: e.id, patientId: auth.userId });
    return svc.detail(e.id, auth.userId);
  },

  list: ({ auth, query }: CtxOf<typeof listEncounters>): Promise<ResOf<typeof listEncounters>> => svc.listMine(auth, query),

  async get({ auth, params, req }: CtxOf<typeof getEncounter>): Promise<ResOf<typeof getEncounter>> {
    const e = await svc.open(auth, params.id);
    await audit(req, { action: 'encounter.read', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return svc.detail(e.id, auth.userId);
  },

  async messages({ auth, params, query, req }: CtxOf<typeof listMessages>): Promise<ResOf<typeof listMessages>> {
    const { encounter: e, messages } = await svc.messages(auth, params.id, query.after, query.limit);
    await audit(req, { action: 'encounter.messages.read', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return messages;
  },

  async sendText({ auth, params, body, req }: CtxOf<typeof sendText>): Promise<ResOf<typeof sendText>> {
    const { encounter: e, result } = await svc.sendText(auth, params.id, body);
    await audit(req, { action: 'encounter.message.create', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return result;
  },

  async sendAttachment({ auth, params, body, req }: CtxOf<typeof sendAttachment>): Promise<ResOf<typeof sendAttachment>> {
    const { encounter: e, attachmentId, result } = await svc.sendAttachment(auth, params.id, req.file, body);
    if (attachmentId) await audit(req, { action: 'encounter.attachment.create', resourceType: 'attachment', resourceId: attachmentId, patientId: e.patientId });
    return result;
  },

  async markRead({ auth, params }: CtxOf<typeof markRead>): Promise<ResOf<typeof markRead>> {
    await svc.markRead(auth, params.id);
    return { ok: true };
  },

  async requestDoctor({ auth, params, req }: CtxOf<typeof requestDoctorContract>): Promise<ResOf<typeof requestDoctorContract>> {
    const e = await svc.requestDoctor(auth, params.id);
    await audit(req, { action: 'encounter.request_doctor', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return { ok: true };
  },

  async close({ auth, params, body, req }: CtxOf<typeof closeEncounter>): Promise<ResOf<typeof closeEncounter>> {
    const { encounter: e, changed } = await svc.close(auth, params.id, body.reason);
    if (changed) await audit(req, { action: 'encounter.close', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return { ok: true };
  },
};
