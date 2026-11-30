import type { Prisma } from '@prisma/client';
import { badRequest, notFound } from '../../core/errors/app-error.js';
import { decryptNullable } from '../../core/security/crypto.js';
import { verifyPassword } from '../auth/password.service.js';
import { verifySecondFactor } from '../auth/mfa.service.js';
import { describeAction } from '../audit/audit.model.js';
import { toPatientProfileDto } from '../patients/patient.dto.js';
import { assertCanDelete, deleteOwnAccount, deletionPreview } from './account-deletion.service.js';
import { usersRepository as repo } from './users.repository.js';

/** The signed-in user's own account: details, consent (NDPA), who accessed their record, export and deletion. */
export const usersService = {
  me: (userId: string) => repo.me(userId),
  update: (userId: string, data: Prisma.UserUpdateInput) => repo.update(userId, data),

  consents: (patientId: string) => repo.consents(patientId),
  async grantConsent(patientId: string, hospitalId: string, scope: 'FULL_RECORD' | 'ENCOUNTERS_ONLY') {
    if (!(await repo.verifiedHospital(hospitalId))) throw notFound('Hospital');
    return repo.replaceConsent(patientId, hospitalId, scope);
  },
  async revokeConsent(patientId: string, id: string) {
    if (!(await repo.revokeConsent(patientId, id)).count) throw notFound('Consent');
  },

  /** Everyone (other than the patient) who touched the patient's health data, newest first. */
  async accessLog(patientId: string, page: { page: number; pageSize: number }) {
    const rows = await repo.accessBy(patientId, { skip: (page.page - 1) * page.pageSize, take: page.pageSize });
    const names = new Map((await repo.names(rows.map((r) => r.actorId).filter((x): x is string => !!x))).map((a) => [a.id, `${a.firstName} ${a.lastName}`]));
    return rows.map((r) => ({ at: r.createdAt.toISOString(), action: r.action, description: describeAction(r.action), actorName: r.actorId ? (names.get(r.actorId) ?? null) : null, actorRole: r.actorRole }));
  },

  /** A complete, readable copy of the user's data (messages decrypted). Secrets are never included. */
  async exportData(userId: string) {
    const [user, encounters] = await Promise.all([repo.exportAccount(userId), repo.exportEncounters(userId)]);
    const { passwordHash: _p, mfaSecretEnc: _m, mfaPendingSecretEnc: _mp, patientProfile, ...account } = user;
    return {
      exportedAt: new Date().toISOString(),
      account,
      medicalProfile: patientProfile ? toPatientProfileDto(patientProfile) : null,
      encounters: encounters.map((e) => ({
        id: e.id,
        title: e.title,
        status: e.status,
        triageLevel: e.triageLevel,
        createdAt: e.createdAt,
        triage: e.triages,
        messages: e.messages.map((m) => ({ at: m.createdAt, from: m.senderType, type: m.type, text: decryptNullable(m.bodyEnc), transcript: decryptNullable(m.transcriptEnc) })),
      })),
    };
  },

  deletionPreview: async (userId: string) => deletionPreview(await repo.findById(userId)),

  /** Password, then the up-front eligibility check (so a refusal never burns a code), then the second factor. */
  async deleteAccount(userId: string, input: { password: string; code?: string; recoveryCode?: string; closeHospitals: boolean }) {
    const user = await repo.findById(userId);
    if (!(await verifyPassword(user.passwordHash, input.password))) throw badRequest('Password is incorrect');
    await assertCanDelete(user, { closeHospitals: input.closeHospitals });
    if (user.mfaEnabledAt && !(await verifySecondFactor(user, input))) throw badRequest('Enter a current authenticator code or a recovery code');
    return { user, result: await deleteOwnAccount(user, { closeHospitals: input.closeHospitals }) };
  },
};
