import type { z } from 'zod';
import { badRequest, notFound } from '../errors/app-error.js';
import { patientsRepository as repo } from '../repositories/patients.repository.js';
import type { RequestMeta } from '../models/request.model.js';
import { audit } from './audit.service.js';
import { historyBodies, toPatientProfileDto, toProfileWrite, type HistoryKind, type patientProfileUpdate } from '../dtos/patients.dto.js';

type HistoryBody = z.output<(typeof historyBodies)[HistoryKind]>;

/** A patient's medical profile: the details doctors see when they take a case. */
export const patientsService = {
  async getProfile(meta: RequestMeta, userId: string) {
    const p = toPatientProfileDto(await repo.getOrCreate(userId));
    await audit(meta, { action: 'patient.profile.read', resourceType: 'patient', resourceId: userId, patientId: userId });
    return p;
  },

  async updateProfile(meta: RequestMeta, userId: string, body: z.output<typeof patientProfileUpdate>) {
    if (body.preferredHospitalId && !(await repo.isVerifiedHospital(body.preferredHospitalId))) throw badRequest('Choose a verified hospital');
    const p = toPatientProfileDto(await repo.upsert(userId, toProfileWrite(body)));
    await audit(meta, { action: 'patient.profile.update', resourceType: 'patient', resourceId: userId, patientId: userId, metadata: { fields: Object.keys(body) } });
    return p;
  },

  async addHistory(meta: RequestMeta, userId: string, kind: HistoryKind, body: HistoryBody) {
    await repo.getOrCreate(userId);
    const row = kind === 'allergies' ? await repo.addAllergy(userId, body as z.output<typeof historyBodies.allergies>) : kind === 'medications' ? await repo.addMedication(userId, body as z.output<typeof historyBodies.medications>) : await repo.addCondition(userId, body as z.output<typeof historyBodies.conditions>);
    await audit(meta, { action: `patient.${kind}.add`, resourceType: kind, resourceId: row.id, patientId: userId });
    return { id: row.id };
  },

  async removeHistory(meta: RequestMeta, userId: string, kind: HistoryKind, id: string) {
    const r = kind === 'allergies' ? await repo.removeAllergy(userId, id) : kind === 'medications' ? await repo.stopMedication(userId, id) : await repo.removeCondition(userId, id);
    if (r.count === 0) throw notFound('Entry');
    await audit(meta, { action: `patient.${kind}.remove`, resourceType: kind, resourceId: id, patientId: userId });
  },
};
