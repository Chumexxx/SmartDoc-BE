import type { Prisma, User } from '@prisma/client';
import { AppError, badRequest, conflict, notFound, tooMany, unauthorized } from '../errors/app-error.js';
import { MFA_REQUIRED_ROLES } from '../security/permissions.js';
import { sendEmail } from '../integrations/email.js';
import { notify } from './notifications.service.js';
import { joinHospital } from './memberships.service.js';
import { hashPassword, verifyPassword } from './password.service.js';
import { consumeOtp, createOtp } from './otp.service.js';
import { recoveryCodesLeft, verifySecondFactor, type SecondFactor } from './mfa.service.js';
import { issueSession, revokeAllForUser, revokeFamily, rotateRefreshToken, signPurposeToken, verifyPurposeToken, type IssuedSession, type SessionMeta } from './token.service.js';
import type { AuthContext } from '../middleware/auth.middleware.js';
import { asActor, type RequestMeta } from '../models/request.model.js';
import { toMeDto } from '../dtos/users.dto.js';
import { usersRepository } from '../repositories/users.repository.js';
import { audit } from './audit.service.js';
import { facilityRegistryService } from './facility-registry.service.js';
import type { HospitalRegistration } from '../dtos/auth.dto.js';
import { authRepository as repo } from '../repositories/auth.repository.js';

export const LOCK_AFTER = 5;
export const LOCK_MINUTES = 15;
const REGISTERED_MESSAGE = 'Check your email for a 6-digit verification code.';

/** Where a new session was issued from (stored on the refresh token). */
export const sessionMeta = (m: RequestMeta): SessionMeta => ({ userAgent: m.userAgent ?? undefined, ip: m.ip ?? undefined });

/** A new session as the API returns it. The route layer decides where the refresh token goes (cookie or body). */
export async function sessionView(userId: string, session: IssuedSession) {
  const user = await usersRepository.me(userId);
  return {
    accessToken: session.accessToken,
    expiresIn: session.expiresIn,
    refreshToken: session.refreshToken,
    mfaSetupRequired: MFA_REQUIRED_ROLES.has(user.role) && !user.mfaEnabledAt,
    user: toMeDto(user),
  };
}
export type SessionView = Awaited<ReturnType<typeof sessionView>>;

async function sendVerificationCode(user: Pick<User, 'id' | 'email' | 'firstName'>) {
  const code = await createOtp(user.id, 'EMAIL_VERIFY');
  await sendEmail({
    to: user.email,
    subject: 'Your SmartDoc verification code',
    text: `Hi ${user.firstName},\n\nYour SmartDoc verification code is ${code}. It expires in 30 minutes.\n\nIf you didn't create a SmartDoc account, you can ignore this email.`,
  });
}

/** Registration never reveals whether an email exists: the owner gets a notice instead, and the reply is identical. */
async function existingEmailNotice(address: string) {
  await sendEmail({
    to: address,
    subject: 'SmartDoc sign-up attempt',
    text: "Someone tried to create a SmartDoc account with this email address. If it was you, sign in instead or reset your password.\n\nIf it wasn't you, no action is needed.",
  });
}

/** Cooldown (429) errors are swallowed on "always succeeds" endpoints so responses stay uniform. */
const ignoreCooldown = (err: unknown) => {
  if (!(err instanceof AppError && err.status === 429)) throw err;
};

export async function securityEmail(user: { email: string | null; firstName: string }, subject: string, what: string) {
  await sendEmail({ to: user.email, subject, text: `Hi ${user.firstName},\n\n${what}\n\nIf this wasn't you, reset your password immediately and contact SmartDoc support.` });
}

/** Sign-up, email verification, sign-in (with lockout), passwords and hospital invitations. */
export const authService = {
  async registerPatient(input: { email: string; password: string; firstName: string; lastName: string; phone?: string; preferredLanguage: 'en' | 'pcm' | 'yo' | 'ha' | 'ig' }) {
    if (await repo.byEmail(input.email)) {
      await existingEmailNotice(input.email);
      return { email: input.email, message: REGISTERED_MESSAGE };
    }
    if (input.phone && (await repo.byPhone(input.phone))) throw conflict('This phone number is already linked to an account');
    const user = await repo.createPatient({ email: input.email, phone: input.phone, passwordHash: await hashPassword(input.password), firstName: input.firstName, lastName: input.lastName, preferredLanguage: input.preferredLanguage });
    await sendVerificationCode(user);
    return { email: input.email, message: REGISTERED_MESSAGE };
  },

  /**
   * A hospital registers as a facility in the national Health Facility Registry: the name, state and LGA come from the
   * registry, and each facility can have only one SmartDoc account. The facility's officially registered email is told,
   * so a real hospital finds out if someone else registers it. SmartDoc admins then verify the documents.
   */
  async registerHospital(input: HospitalRegistration, admin: { email: string; password: string; firstName: string; lastName: string; phone?: string }) {
    const { facilityCode, ...details } = input;
    const facility = await facilityRegistryService.forRegistration(facilityCode);
    const hospital: Prisma.HospitalCreateInput = {
      ...details,
      name: facility.name,
      registrationNumber: facility.facilityCode,
      state: facility.state,
      city: facility.lga,
      registryEntry: { connect: { id: facility.id } },
    };
    if (await repo.byEmail(admin.email)) {
      await existingEmailNotice(admin.email);
      return { email: admin.email, message: REGISTERED_MESSAGE };
    }
    const { password, ...rest } = admin;
    const user = await repo.createHospitalWithAdmin(hospital, { ...rest, passwordHash: await hashPassword(password) });
    await sendVerificationCode(user);
    if (facility.email && facility.email !== user.email) {
      await sendEmail({
        to: facility.email,
        subject: `${facility.name} was registered on SmartDoc`,
        text: `Hello,\n\nSomeone has registered ${facility.name} (facility code ${facility.facilityCode}) on SmartDoc, the telehealth service, using the email ${user.email}. SmartDoc will check the registration before the hospital can receive patients.\n\nIf your facility did not do this, please reply to this email or contact support@smartdoc.ng so we can stop it.`,
      }).catch(() => undefined);
    }
    return { email: admin.email, message: REGISTERED_MESSAGE };
  },

  async verifyEmail(meta: RequestMeta, email: string, code: string) {
    const user = await repo.byEmail(email);
    if (!user || user.emailVerifiedAt) throw badRequest('This code has expired. Request a new one.');
    await consumeOtp(user.id, 'EMAIL_VERIFY', code);
    await repo.update(user.id, { emailVerifiedAt: new Date(), status: 'ACTIVE' });
    await audit(asActor(meta, user), { action: 'auth.email.verified', resourceType: 'user', resourceId: user.id });
    return { ok: true as const };
  },

  async resendVerification(email: string) {
    const user = await repo.byEmail(email);
    if (user && !user.emailVerifiedAt) await sendVerificationCode(user).catch(ignoreCooldown);
    return { ok: true as const };
  },

  /**
   * Password step. Returns either a session, or a short-lived token for the second step when two-step verification is
   * on. Five wrong passwords lock sign-in for 15 minutes. The session's mfa claim means a second factor was used.
   */
  async login(meta: RequestMeta, email: string, password: string) {
    const user = await repo.byEmail(email);
    if (user?.lockedUntil && user.lockedUntil > new Date()) throw tooMany(`Too many failed attempts. Try again after ${user.lockedUntil.toLocaleTimeString('en-NG')}.`);
    if (!user || !(await verifyPassword(user.passwordHash, password))) {
      if (user) {
        const fails = user.failedLoginCount + 1;
        await repo.update(user.id, { failedLoginCount: fails >= LOCK_AFTER ? 0 : fails, lockedUntil: fails >= LOCK_AFTER ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null });
      }
      if (user) await audit(asActor(meta, user), { action: 'auth.login.failed', resourceType: 'user', resourceId: user.id });
      throw unauthorized('Incorrect email or password');
    }
    if (!user.emailVerifiedAt) throw badRequest('Verify your email before signing in', { code: 'EMAIL_NOT_VERIFIED', email: user.email });
    if (user.status !== 'ACTIVE') throw unauthorized('This account is not active. Contact support.');
    await repo.update(user.id, { failedLoginCount: 0, lockedUntil: null });
    if (user.mfaEnabledAt) return { mfaRequired: true as const, mfaToken: signPurposeToken(user.id, 'mfa-login', 5 * 60) };
    await repo.update(user.id, { lastLoginAt: new Date() });
    const session = await issueSession(user, false, sessionMeta(meta));
    await audit(asActor(meta, user), { action: 'auth.login', resourceType: 'user', resourceId: user.id });
    return { mfaRequired: false as const, session: await sessionView(user.id, session) };
  },

  /** Second step: an authenticator code or a recovery code. Five wrong codes lock sign-in for 15 minutes. */
  async loginMfa(meta: RequestMeta, mfaToken: string, factor: SecondFactor) {
    const user = await repo.byId(verifyPurposeToken(mfaToken, 'mfa-login'));
    if (!user?.mfaSecretEnc || !user.mfaEnabledAt || user.status !== 'ACTIVE') throw unauthorized();
    if (user.lockedUntil && user.lockedUntil > new Date()) throw tooMany(`Too many failed attempts. Try again after ${user.lockedUntil.toLocaleTimeString('en-NG')}.`);
    const via = await verifySecondFactor(user, factor);
    if (!via) {
      const fails = user.mfaFailedCount + 1;
      await repo.update(user.id, { mfaFailedCount: fails >= LOCK_AFTER ? 0 : fails, lockedUntil: fails >= LOCK_AFTER ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null });
      await audit(asActor(meta, user), { action: 'auth.mfa.failed', resourceType: 'user', resourceId: user.id });
      throw badRequest(factor.recoveryCode ? 'That recovery code is incorrect or has already been used.' : 'That code is incorrect or has already been used.');
    }
    await repo.update(user.id, { lastLoginAt: new Date(), mfaFailedCount: 0 });
    const session = await issueSession(user, true, sessionMeta(meta));
    let left: number | null = null;
    if (via === 'recovery') {
      left = await recoveryCodesLeft(user.id);
      await securityEmail(user, 'A SmartDoc recovery code was used', `Someone signed in to your SmartDoc account with one of your recovery codes. You have ${left} left. If you've lost your authenticator, change it from Account → Security, and create new recovery codes.`);
    }
    await audit(asActor(meta, user), { action: 'auth.login', resourceType: 'user', resourceId: user.id, metadata: { mfa: via } });
    if (via === 'recovery') await audit(asActor(meta, user), { action: 'auth.mfa.recovery_used', resourceType: 'user', resourceId: user.id, metadata: { left } });
    return { session: await sessionView(user.id, session), recoveryCodesLeft: left };
  },

  mfaSetupRequired: (user: Pick<User, 'role' | 'mfaEnabledAt'>) => MFA_REQUIRED_ROLES.has(user.role) && !user.mfaEnabledAt,

  /** Swap a refresh token for a new session (the old token is spent; reuse revokes the whole family). */
  async refresh(meta: RequestMeta, presented: string | undefined) {
    if (!presented) throw unauthorized('Session expired. Please sign in again.');
    const session = await rotateRefreshToken(presented, sessionMeta(meta));
    return sessionView(await repo.refreshOwner(session.refreshToken), session);
  },

  async logout(meta: RequestMeta, auth: AuthContext) {
    await revokeFamily(auth.sessionId);
    await audit(meta, { action: 'auth.logout', resourceType: 'user', resourceId: auth.userId });
    return { ok: true as const };
  },

  async logoutEverywhere(meta: RequestMeta, auth: AuthContext) {
    await revokeAllForUser(auth.userId);
    await audit(meta, { action: 'auth.logout.all', resourceType: 'user', resourceId: auth.userId });
    return { ok: true as const };
  },

  async forgotPassword(email: string) {
    const user = await repo.byEmail(email);
    if (!user || user.status !== 'ACTIVE') return { ok: true as const };
    try {
      const code = await createOtp(user.id, 'PASSWORD_RESET');
      await sendEmail({
        to: user.email,
        subject: 'Reset your SmartDoc password',
        text: `Hi ${user.firstName},\n\nYour password reset code is ${code}. It expires in 15 minutes.\n\nIf you didn't ask to reset your password, ignore this email — your password won't change.`,
      });
    } catch (err) {
      ignoreCooldown(err);
    }
    return { ok: true as const };
  },

  /** Resetting signs out every device. */
  async resetPassword(meta: RequestMeta, email: string, code: string, newPassword: string) {
    const user = await repo.byEmail(email);
    if (!user) throw badRequest('This code has expired. Request a new one.');
    await consumeOtp(user.id, 'PASSWORD_RESET', code);
    await repo.update(user.id, { passwordHash: await hashPassword(newPassword), failedLoginCount: 0, lockedUntil: null });
    await revokeAllForUser(user.id);
    await audit(asActor(meta, user), { action: 'auth.password.reset', resourceType: 'user', resourceId: user.id });
    return { ok: true as const };
  },

  /** Changing signs out every other device. */
  async changePassword(meta: RequestMeta, userId: string, sessionId: string, current: string, next: string) {
    const user = await repo.byIdOrThrow(userId);
    if (!(await verifyPassword(user.passwordHash, current))) throw badRequest('Current password is incorrect');
    await repo.update(user.id, { passwordHash: await hashPassword(next) });
    await repo.revokeOtherSessions(user.id, sessionId);
    await audit(meta, { action: 'auth.password.change', resourceType: 'user', resourceId: user.id });
    return { ok: true as const };
  },

  // ─── Invitations: hospitals are how doctors (and co-administrators) get onto SmartDoc ───

  async inviteInfo(token: string) {
    const invite = await repo.liveInvite(token);
    if (!invite) throw notFound('Invitation');
    return { email: invite.email, firstName: invite.firstName, lastName: invite.lastName, role: invite.role, hospitalName: invite.hospital.name, accountExists: !!(await repo.byEmail(invite.email)) };
  },

  async acceptInvite(meta: RequestMeta, token: string, input: { password: string; phone?: string; mdcnLicenseNumber?: string; specialty?: string }) {
    const invite = await repo.liveInvite(token);
    if (!invite) throw notFound('Invitation');
    if (invite.role === 'DOCTOR' && !input.mdcnLicenseNumber) throw badRequest('Your MDCN licence number is required');
    if (await repo.byEmail(invite.email)) throw conflict('You already have a SmartDoc account. Sign in, then open the invitation link again to join.');
    const { password, ...rest } = input;
    const user = await repo.createFromInvite(invite, { ...rest, passwordHash: await hashPassword(password) });
    await audit(asActor(meta, user), { action: 'invite.accepted', resourceType: 'invite', resourceId: invite.id });
    return { ok: true as const };
  },

  /** An existing account joins (or rejoins) a hospital. Licence verification carries over. */
  async joinInvite(meta: RequestMeta, userId: string, token: string) {
    const invite = await repo.liveInvite(token);
    const user = await repo.byIdOrThrow(userId);
    // 404 rather than 403: don't confirm the invite exists to someone it wasn't sent to.
    if (!invite || user.email !== invite.email) throw notFound('Invitation');
    if (invite.role === 'DOCTOR' && user.role !== 'DOCTOR') throw badRequest('This invitation is for a doctor account');
    if (invite.role === 'ADMIN' && user.role !== 'HOSPITAL') throw badRequest('This invitation is for a hospital administrator account');
    await joinHospital(user.id, invite.hospitalId, invite.role);
    await repo.markInviteAccepted(invite.id);
    const admins = await repo.activeHospitalAdmins(invite.hospitalId, user.id);
    await notify(admins.map((a) => a.userId), {
      type: 'membership.joined',
      title: `${user.firstName} ${user.lastName} joined ${invite.hospital.name}`,
      body: invite.role === 'DOCTOR' ? 'They can now take your cases.' : 'They can now manage the hospital.',
      data: { hospitalId: invite.hospitalId },
    });
    await audit(meta, { action: 'invite.joined', resourceType: 'invite', resourceId: invite.id, metadata: { hospitalId: invite.hospitalId } });
    return { ok: true as const, hospitalId: invite.hospitalId, hospitalName: invite.hospital.name };
  },
};
