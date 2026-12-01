import type { CtxOf, ResOf } from '../routes/define-route.js';
import { audit } from '../services/audit.service.js';
import { patientsService } from '../services/patients.service.js';
import type { addHistory, getProfile, HistoryKind, removeHistory, updateProfile } from '../dtos/patients.dto.js';

/** HTTP layer for the signed-in patient's medical profile. Every read and change is audited against the patient. */
export const patientsController = {
  async getProfile({ auth, req }: CtxOf<typeof getProfile>): Promise<ResOf<typeof getProfile>> {
    const p = await patientsService.getProfile(auth.userId);
    await audit(req, { action: 'patient.profile.read', resourceType: 'patient', resourceId: auth.userId, patientId: auth.userId });
    return p;
  },

  async updateProfile({ auth, body, req }: CtxOf<typeof updateProfile>): Promise<ResOf<typeof updateProfile>> {
    const p = await patientsService.updateProfile(auth.userId, body);
    await audit(req, { action: 'patient.profile.update', resourceType: 'patient', resourceId: auth.userId, patientId: auth.userId, metadata: { fields: Object.keys(body) } });
    return p;
  },

  addHistory:
    <K extends HistoryKind>(kind: K) =>
    async ({ auth, body, req }: CtxOf<ReturnType<typeof addHistory<K>>>): Promise<ResOf<ReturnType<typeof addHistory<K>>>> => {
      const row = await patientsService.addHistory(auth.userId, kind, body as Parameters<typeof patientsService.addHistory>[2]);
      await audit(req, { action: `patient.${kind}.add`, resourceType: kind, resourceId: row.id, patientId: auth.userId });
      return { id: row.id };
    },

  removeHistory:
    (kind: HistoryKind) =>
    async ({ auth, params, req }: CtxOf<typeof removeHistory>) => {
      await patientsService.removeHistory(auth.userId, kind, params.id);
      await audit(req, { action: `patient.${kind}.remove`, resourceType: kind, resourceId: params.id, patientId: auth.userId });
    },
};
