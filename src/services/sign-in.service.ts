import type { User } from '@prisma/client';
import { AppError, badRequest, conflict, forbidden, unauthorized, unavailable } from '../errors/app-error.js';
import type { AuthContext } from '../middleware/auth.middleware.js';
import { sendSms } from '../integrations/sms.js';
import { identityConfigured, identityVerifier, type Provider, type VerifiedIdentity } from '../integrations/identity.js';
import { sha256 } from '../security/crypto.js';
import { WA_TEMPLATES } from '../models/whatsapp.model.js';
import { asActor, type RequestMeta } from '../models/request.model.js';
import { authRepository as repo } from '../repositories/auth.repository.js';
import { whatsappRepository } from '../repositories/whatsapp.repository.js';
import { consumeOtp, createOtp } from './otp.service.js';
import { issueSession, signPurposeToken } from './token.service.js';
import { sessionMeta, sessionView } from './auth.service.js';
import { reachable, sendToPatient } from './whatsapp-outbound.service.js';
import { toMeDto } from '../dtos/users.dto.js';
import { usersRepository } from '../repositories/users.repository.js';
import { audit } from './audit.service.js';

const PHONE_CODE_SENT = 'If this number has a SmartDoc account, we sent it a 6-digit code (on WhatsApp, or by SMS).';

/** The same ending for every way of signing in: account checks, two-step verification when it's on, then a session. */
async function finish(meta: RequestMeta, user: User, via: string) {
  if (user.status === 'SUSPENDED' || user.status === 'DEACTIVATED') throw unauthorized('This account is not active. Contact support.');
  if (user.mfaEnabledAt) return { mfaRequired: true as const, mfaToken: signPurposeToken(user.id, 'mfa-login', 5 * 60) };
  await repo.update(user.id, { lastLoginAt: new Date(), ...(user.status === 'PENDING' ? { status: 'ACTIVE' } : {}) });
  const session = await issueSession(user, false, sessionMeta(meta));
  await audit(asActor(meta, user), { action: 'auth.login', resourceType: 'user', resourceId: user.id, metadata: { via } });
  return { mfaRequired: false as const, session: await sessionView(user.id, session) };
}

/** Social sign-in and phone sign-in are for patients. Staff use email, password and two-step verification. */
function patientsOnly(user: User) {
  if (user.role !== 'PATIENT') throw forbidden('This account signs in with email and password. Use "Sign in with email".');
}

async function verified(provider: Provider, idToken: string): Promise<VerifiedIdentity> {
  if (!identityConfigured(provider)) throw unavailable('SIGN_IN_UNAVAILABLE', `${provider === 'google' ? 'Google' : 'Apple'} sign-in is not set up yet`);
  try {
    return await identityVerifier().verify(provider, idToken);
  } catch {
    throw unauthorized(`We couldn't confirm your ${provider === 'google' ? 'Google' : 'Apple'} sign-in. Please try again.`);
  }
}

const subField = (provider: Provider) => (provider === 'google' ? 'googleSub' : 'appleSub');

export const signInService = {
  // ─── Phone number + one-time code (patients who started on WhatsApp, or registered with a phone) ───
  async startPhone(phone: string) {
    const user = await repo.byPhone(phone);
    if (!user || user.role !== 'PATIENT' || user.status === 'SUSPENDED' || user.status === 'DEACTIVATED') return { message: PHONE_CODE_SENT };
    let code: string;
    try {
      code = await createOtp(user.id, 'PHONE_LOGIN');
    } catch (err) {
      if (err instanceof AppError && err.status === 429) return { message: PHONE_CODE_SENT };
      throw err;
    }
    // WhatsApp first (free for authentication templates in many markets, and where these patients already are), else SMS.
    if (reachable(user)) {
      await sendToPatient(user, { kind: 'template', name: WA_TEMPLATES.signInCode, language: 'en', params: [code], codeButton: code });
    } else {
      await sendSms(phone, `${code} is your SmartDoc sign-in code. It expires in 10 minutes. Never share it.`);
    }
    return { message: PHONE_CODE_SENT };
  },

  async verifyPhone(meta: RequestMeta, phone: string, code: string) {
    const user = await repo.byPhone(phone);
    if (!user || user.role !== 'PATIENT') throw badRequest('That code is incorrect.');
    await consumeOtp(user.id, 'PHONE_LOGIN', code);
    if (!user.phoneVerifiedAt) await repo.update(user.id, { phoneVerifiedAt: new Date() });
    return finish(meta, user, 'phone');
  },

  // ─── One-time links sent on WhatsApp ───
  async useMagicLink(meta: RequestMeta, token: string) {
    const userId = await whatsappRepository.useMagicLink(sha256(token));
    if (!userId) throw badRequest('This link has expired or was already used. Send "LINK" to SmartDoc on WhatsApp for a new one.');
    const user = await repo.byIdOrThrow(userId);
    patientsOnly(user);
    return finish(meta, user, 'whatsapp-link');
  },

  // ─── Google and Apple ───
  /**
   * Sign in (or sign up) with Google or Apple. A known account signs in; a patient with the same verified email gets
   * the provider linked; otherwise a new patient account is created, after the terms are accepted.
   */
  async social(meta: RequestMeta, provider: Provider, input: { idToken: string; acceptTerms?: boolean; firstName?: string; lastName?: string; preferredLanguage?: User['preferredLanguage'] }) {
    const id = await verified(provider, input.idToken);
    const field = subField(provider);
    let user = await repo.bySub(field, id.sub);
    if (!user && id.email && id.emailVerified) {
      const byEmail = await repo.byEmail(id.email);
      if (byEmail) {
        patientsOnly(byEmail);
        user = await repo.update(byEmail.id, { [field]: id.sub, emailVerifiedAt: byEmail.emailVerifiedAt ?? new Date() });
        await audit(asActor(meta, user), { action: 'auth.social.link', resourceType: 'user', resourceId: user.id, metadata: { provider } });
      }
    }
    if (!user) {
      if (!input.acceptTerms) throw badRequest('Please accept the terms and privacy notice to create your account', { code: 'TERMS_REQUIRED' });
      user = await repo.createSocialPatient({
        [field]: id.sub,
        email: id.email && id.emailVerified ? id.email : null,
        emailVerifiedAt: id.email && id.emailVerified ? new Date() : null,
        firstName: (input.firstName ?? id.firstName ?? 'SmartDoc').slice(0, 100),
        lastName: (input.lastName ?? id.lastName ?? 'patient').slice(0, 100),
        preferredLanguage: input.preferredLanguage ?? 'en',
      });
      await audit(asActor(meta, user), { action: 'auth.register', resourceType: 'user', resourceId: user.id, patientId: user.id, metadata: { via: provider } });
    }
    patientsOnly(user);
    return finish(meta, user, provider);
  },

  /** Signed in already (e.g. by phone): connect Google or Apple, and take its email if the account has none yet. */
  async linkSocial(auth: AuthContext, meta: RequestMeta, provider: Provider, idToken: string) {
    const id = await verified(provider, idToken);
    const field = subField(provider);
    const owner = await repo.bySub(field, id.sub);
    if (owner && owner.id !== auth.userId) throw conflict(`This ${provider === 'google' ? 'Google' : 'Apple'} account is already linked to another SmartDoc account`);
    const me = await repo.byIdOrThrow(auth.userId);
    patientsOnly(me);
    const addEmail = !me.email && id.email && id.emailVerified && !(await repo.byEmail(id.email));
    await repo.update(me.id, { [field]: id.sub, ...(addEmail ? { email: id.email, emailVerifiedAt: new Date() } : {}) });
    await audit(meta, { action: 'auth.social.link', resourceType: 'user', resourceId: me.id, metadata: { provider } });
    return toMeDto(await usersRepository.me(me.id));
  },
};
