import type { CtxOf } from '../models/handler-context.model.js';
import { patientsService as svc } from '../services/patients.service.js';
import type { addHistory, getProfile, HistoryKind, removeHistory, updateProfile } from '../dtos/patients.dto.js';

/** The signed-in patient's medical profile. */
export const patientsController = {
  getProfile: ({ auth, meta }: CtxOf<typeof getProfile>) => svc.getProfile(meta, auth.userId),
  updateProfile: ({ auth, meta, body }: CtxOf<typeof updateProfile>) => svc.updateProfile(meta, auth.userId, body),
  addHistory:
    <K extends HistoryKind>(kind: K) =>
    ({ auth, meta, body }: CtxOf<ReturnType<typeof addHistory<K>>>) =>
      svc.addHistory(meta, auth.userId, kind, body as Parameters<typeof svc.addHistory>[3]),
  removeHistory:
    (kind: HistoryKind) =>
    ({ auth, meta, params }: CtxOf<typeof removeHistory>) =>
      svc.removeHistory(meta, auth.userId, kind, params.id),
};
