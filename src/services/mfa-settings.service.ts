import { badRequest, conflict, forbidden } from '../errors/app-error.js';
import { MFA_RECOMMENDED_ROLES, MFA_REQUIRED_ROLES } from '../security/permissions.js';
import type { AuthContext } from '../middleware/auth.middleware.js';
import { verifyPassword } from './password.service.js';
import { clearMfa, issueRecoveryCodes, newMfaSecret, recoveryCodesLeft, verifySecondFactor, verifyTotpOnce } from './mfa.service.js';
import { issueSession, revokeFamily } from './token.service.js';
import type { RequestMeta } from '../models/request.model.js';
import { audit } from './audit.service.js';
import { authRepository as repo } from '../repositories/auth.repository.js';
import { securityEmail, sessionMeta, sessionView } from './auth.service.js';
import type { Reauth } from '../dtos/auth.dto.js';

/** Password AND a second factor, for sensitive changes. Reports whether a recovery code was spent (for the audit trail). */
async function reauthenticate(userId: string, body: Reauth) {
  const user = await repo.byIdOrThrow(userId);
  if (!(await verifyPassword(user.passwordHash, body.password))) throw badRequest('Your password is incorrect');
  if (!user.mfaEnabledAt) throw badRequest('Two-step verification is not on');
  const via = await verifySecondFactor(user, body);
  if (!via) throw badRequest('That code is incorrect or has already been used');
  return { user, usedRecovery: via === 'recovery' };
}

/**
 * The user's own two-step verification: optional unless MFA_REQUIRED_ROLES lists their role, recommended for staff and
 * admins. Every change needs re-authentication and sends a security email.
 */
export const mfaSettingsService = {
  async status(userId: string) {
    const user = await repo.byIdOrThrow(userId);
    return {
      enabled: !!user.mfaEnabledAt,
      enabledAt: user.mfaEnabledAt?.toISOString() ?? null,
      required: MFA_REQUIRED_ROLES.has(user.role),
      recommended: MFA_RECOMMENDED_ROLES.has(user.role),
      recoveryCodesLeft: user.mfaEnabledAt ? await recoveryCodesLeft(user.id) : 0,
    };
  },

  async setup(userId: string) {
    const user = await repo.byIdOrThrow(userId);
    if (user.mfaEnabledAt) throw conflict('Two-step verification is already on. To move to a new phone, use "Change authenticator".');
    const { secret, secretEnc, otpauthUrl } = newMfaSecret(user.email ?? user.phone ?? user.firstName);
    await repo.update(user.id, { mfaSecretEnc: secretEnc, mfaLastStep: null });
    return { otpauthUrl, secret };
  },

  /** Confirm with a code: turns it on, issues 10 recovery codes (shown once) and upgrades the session. */
  async enable(auth: AuthContext, meta: RequestMeta, code: string) {
    const user = await repo.byIdOrThrow(auth.userId);
    if (!user.mfaSecretEnc) throw badRequest('Start setup first');
    if (user.mfaEnabledAt) throw conflict('Two-step verification is already on');
    if (!(await verifyTotpOnce(user, code))) throw badRequest('That code is incorrect.');
    await repo.update(user.id, { mfaEnabledAt: new Date() });
    const recoveryCodes = await issueRecoveryCodes(user.id);
    await revokeFamily(auth.sessionId);
    await securityEmail(user, 'Two-step verification is on', 'Two-step verification was turned on for your SmartDoc account. Keep your recovery codes somewhere safe.');
    const session = await issueSession(user, true, sessionMeta(meta));
    await audit(meta, { action: 'auth.mfa.enabled', resourceType: 'user', resourceId: user.id });
    return { session: await sessionView(user.id, session), recoveryCodes };
  },

  async regenerateRecoveryCodes(meta: RequestMeta, userId: string, body: Reauth) {
    const { user, usedRecovery } = await reauthenticate(userId, body);
    const recoveryCodes = await issueRecoveryCodes(user.id);
    await securityEmail(user, 'New SmartDoc recovery codes', 'New recovery codes were created for your SmartDoc account. Your old codes no longer work.');
    if (usedRecovery) await audit(meta, { action: 'auth.mfa.recovery_used', resourceType: 'user', resourceId: userId });
    await audit(meta, { action: 'auth.mfa.recovery_regenerated', resourceType: 'user', resourceId: userId });
    return { recoveryCodes };
  },

  async changeStart(meta: RequestMeta, userId: string, body: Reauth) {
    const { user, usedRecovery } = await reauthenticate(userId, body);
    const { secret, secretEnc, otpauthUrl } = newMfaSecret(user.email ?? user.phone ?? user.firstName);
    await repo.update(user.id, { mfaPendingSecretEnc: secretEnc });
    if (usedRecovery) await audit(meta, { action: 'auth.mfa.recovery_used', resourceType: 'user', resourceId: userId });
    return { otpauthUrl, secret };
  },

  /** Finish moving to the new authenticator; the old one stops working and other devices are signed out. */
  async changeConfirm(auth: AuthContext, meta: RequestMeta, code: string) {
    const user = await repo.byIdOrThrow(auth.userId);
    if (!user.mfaPendingSecretEnc) throw badRequest('Start the change first');
    // Steps are per secret, so reset the replay guard for the new one before checking it.
    await repo.update(user.id, { mfaLastStep: null });
    if (!(await verifyTotpOnce(user, code, user.mfaPendingSecretEnc))) throw badRequest('That code is incorrect. Check the new authenticator and try again.');
    await repo.update(user.id, { mfaSecretEnc: user.mfaPendingSecretEnc, mfaPendingSecretEnc: null });
    await repo.revokeOtherSessions(user.id, auth.sessionId);
    await securityEmail(user, 'Your SmartDoc authenticator was changed', 'Two-step verification on your SmartDoc account now uses a new authenticator app. Other devices were signed out.');
    await audit(meta, { action: 'auth.mfa.changed', resourceType: 'user', resourceId: user.id });
    return { ok: true as const };
  },

  async disable(auth: AuthContext, meta: RequestMeta, body: Reauth) {
    if (MFA_REQUIRED_ROLES.has(auth.role)) throw forbidden('Two-step verification is required for your account type and cannot be turned off.');
    const { user, usedRecovery } = await reauthenticate(auth.userId, body);
    await clearMfa(user.id);
    await securityEmail(user, 'Two-step verification is off', 'Two-step verification was turned off for your SmartDoc account. We recommend turning it back on from Account → Security.');
    if (usedRecovery) await audit(meta, { action: 'auth.mfa.recovery_used', resourceType: 'user', resourceId: user.id });
    await audit(meta, { action: 'auth.mfa.disabled', resourceType: 'user', resourceId: user.id });
    return { ok: true as const };
  },
};
