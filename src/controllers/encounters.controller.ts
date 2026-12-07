import type { CtxOf } from '../models/handler-context.model.js';
import { encountersService as svc } from '../services/encounters.service.js';
import type { setChatLanguage, messageSpeech, voiceCapabilities, closeEncounter, getEncounter, listEncounters, listMessages, markRead, requestDoctorContract, sendAttachment, sendText, startEncounter } from '../dtos/encounters.dto.js';

/** Consultations: hands each request to the consultation service (which records every read in the audit trail). */
export const encountersController = {
  start: ({ auth, meta, body }: CtxOf<typeof startEncounter>) => svc.start(meta, auth.userId, body),
  list: ({ auth, query }: CtxOf<typeof listEncounters>) => svc.listMine(auth, query),
  get: ({ auth, meta, params }: CtxOf<typeof getEncounter>) => svc.get(auth, meta, params.id),
  messages: ({ auth, meta, params, query }: CtxOf<typeof listMessages>) => svc.messages(auth, meta, params.id, query.after, query.limit),
  sendText: ({ auth, meta, params, body }: CtxOf<typeof sendText>) => svc.sendText(auth, meta, params.id, body),
  sendAttachment: ({ auth, meta, params, body, req }: CtxOf<typeof sendAttachment>) => svc.sendAttachment(auth, meta, params.id, req.file, body),
  voice: (_ctx: CtxOf<typeof voiceCapabilities>) => svc.voiceCapabilities(),
  speech: ({ auth, meta, params }: CtxOf<typeof messageSpeech>) => svc.speech(auth, meta, params.id, params.messageId),
  markRead: ({ auth, params }: CtxOf<typeof markRead>) => svc.markRead(auth, params.id),
  requestDoctor: ({ auth, meta, params }: CtxOf<typeof requestDoctorContract>) => svc.requestDoctor(auth, meta, params.id),
  setLanguage: ({ auth, meta, params, body }: CtxOf<typeof setChatLanguage>) => svc.setLanguage(auth, meta, params.id, body.language),
  close: ({ auth, meta, params, body }: CtxOf<typeof closeEncounter>) => svc.close(auth, meta, params.id, body.reason),
};
