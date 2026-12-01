import type { Prisma } from '@prisma/client';
import { badRequest, notFound } from '../errors/app-error.js';
import { decryptNullable } from '../security/crypto.js';
import { verifyPassword } from './password.service.js';
import { verifySecondFactor } from './mfa.service.js';
import { describeAction } from '../models/audit.model.js';
import { toPatientProfileDto } from '../dtos/patients.dto.js';
import { assertCanDelete, deleteOwnAccount, deletionPreview } from './account-deletion.service.js';
import { usersRepository as repo } from '../repositories/users.repository.js';
import { toMeDto } from '../dtos/users.dto.js';
import type { RequestMeta } from '../models/request.model.js';
import { audit } from './audit.service.js';

/** The signed-in user's own account: details, consent (NDPA), who accessed their record, export and deletion. */
export const usersService = {
  me: (userId: string) => repo.me(userId),
  profile: async (userId: string) => toMeDto(await repo.me(userId)),

  async update(meta: RequestMeta, userId: string, data: Prisma.UserUpdateInput) {
    const user = await repo.update(userId, data);
    await audit(meta, { action: 'user.update', resourceType: 'user', resourceId: userId, metadata: { fields: Object.keys(data) } });
    return toMeDto(user);
  },

  consents: async (patientId: string) =>
    (await repo.consents(patientId)).map((c) => ({ id: c.id, hospitalId: c.hospitalId, hospitalName: c.hospital.name, scope: c.scope, grantedAt: c.grantedAt.toISOString(), revokedAt: c.revokedAt?.toISOString() ?? null })),

  async grantConsent(meta: RequestMeta, patientId: string, hospitalId: string, scope: 'FULL_RECORD' | 'ENCOUNTERS_ONLY') {
    if (!(await repo.verifiedHospital(hospitalId))) throw notFound('Hospital');
    const c = await repo.replaceConsent(patientId, hospitalId, scope);
    await audit(meta, { action: 'consent.grant', resourceType: 'consent', resourceId: c.id, patientId, metadata: { hospitalId, scope } });
    return { id: c.id };
  },

  async revokeConsent(meta: RequestMeta, patientId: string, id: string) {
    if (!(await repo.revokeConsent(patientId, id)).count) throw notFound('Consent');
    await audit(meta, { action: 'consent.revoke', resourceType: 'consent', resourceId: id, patientId });
  },

  /** Everyone (other than the patient) who touched the patient's health data, newest first. */
  async accessLog(patientId: string, page: { page: number; pageSize: number }) {
    const rows = await repo.accessBy(patientId, { skip: (page.page - 1) * page.pageSize, take: page.pageSize });
    const names = new Map((await repo.names(rows.map((r) => r.actorId).filter((x): x is string => !!x))).map((a) => [a.id, `${a.firstName} ${a.lastName}`]));
    return rows.map((r) => ({ at: r.createdAt.toISOString(), action: r.action, description: describeAction(r.action), actorName: r.actorId ? (names.get(r.actorId) ?? null) : null, actorRole: r.actorRole }));
  },

  /** A complete, readable copy of the user's data (messages decrypted). Secrets are never included. */
  async exportData(meta: RequestMeta, userId: string) {
    await audit(meta, { action: 'data.export', resourceType: 'user', resourceId: userId, patientId: userId });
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
  async deleteAccount(meta: RequestMeta, userId: string, input: { password: string; code?: string; recoveryCode?: string; closeHospitals: boolean }) {
    const user = await repo.findById(userId);
    if (!(await verifyPassword(user.passwordHash, input.password))) throw badRequest('Password is incorrect');
    await assertCanDelete(user, { closeHospitals: input.closeHospitals });
    if (user.mfaEnabledAt && !(await verifySecondFactor(user, input))) throw badRequest('Enter a current authenticator code or a recovery code');
    const result = await deleteOwnAccount(user, { closeHospitals: input.closeHospitals });
    await audit(meta, { action: 'data.delete', resourceType: 'user', resourceId: userId, patientId: user.role === 'PATIENT' ? userId : null, metadata: { role: user.role, ...result } });
    return { ok: true as const, ...result };
  },
};
