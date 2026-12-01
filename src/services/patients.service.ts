import type { z } from 'zod';
import { badRequest, notFound } from '../errors/app-error.js';
import { patientsRepository as repo } from '../repositories/patients.repository.js';
import { historyBodies, toPatientProfileDto, toProfileWrite, type HistoryKind, type patientProfileUpdate } from '../dtos/patients.dto.js';

type HistoryBody = z.output<(typeof historyBodies)[HistoryKind]>;

/** A patient's medical profile: the details doctors see when they take a case. */
export const patientsService = {
  getProfile: async (userId: string) => toPatientProfileDto(await repo.getOrCreate(userId)),

  async updateProfile(userId: string, body: z.output<typeof patientProfileUpdate>) {
    if (body.preferredHospitalId && !(await repo.isVerifiedHospital(body.preferredHospitalId))) throw badRequest('Choose a verified hospital');
    return toPatientProfileDto(await repo.upsert(userId, toProfileWrite(body)));
  },

  async addHistory(userId: string, kind: HistoryKind, body: HistoryBody) {
    await repo.getOrCreate(userId);
    if (kind === 'allergies') return repo.addAllergy(userId, body as z.output<typeof historyBodies.allergies>);
    if (kind === 'medications') return repo.addMedication(userId, body as z.output<typeof historyBodies.medications>);
    return repo.addCondition(userId, body as z.output<typeof historyBodies.conditions>);
  },

  async removeHistory(userId: string, kind: HistoryKind, id: string) {
    const r = kind === 'allergies' ? await repo.removeAllergy(userId, id) : kind === 'medications' ? await repo.stopMedication(userId, id) : await repo.removeCondition(userId, id);
    if (r.count === 0) throw notFound('Entry');
  },
};
