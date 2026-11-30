import type { Request, Response } from 'express';
import { env } from '../../config/env.js';
import { badRequest, unauthorized } from '../../core/errors/app-error.js';
import type { CtxOf, PublicCtxOf, ResOf } from '../../core/http/define-route.js';
import { prisma } from '../../core/database/prisma.js';
import { audit } from '../audit/audit.service.js';
import { meInclude, toMeDto } from '../users/user.dto.js';
import { REFRESH_TTL_DAYS, revokeAllForUser, revokeFamily, rotateRefreshToken, type IssuedSession } from './token.service.js';
import { authService as svc } from './auth.service.js';
import { mfaSettingsService as mfa } from './mfa-settings.service.js';
import type {
  acceptInvite,
  changePassword,
  forgotPassword,
  inviteInfo,
  joinInvite,
  login,
  loginMfa,
  logout,
  mfaChangeConfirm,
  mfaChangeStart,
  mfaDisable,
  mfaEnable,
  mfaRecoveryCodes,
  mfaSetup,
  mfaStatus,
  refresh,
  registerHospital,
  registerPatient,
  resendVerification,
  resetPassword,
  verifyEmail,
} from './auth.dto.js';

// ─── HTTP-only concerns: web clients keep the refresh token in an httpOnly cookie, native clients in the body ───

const REFRESH_COOKIE = 'sd_refresh';
const COOKIE_PATH = '/api/v1/auth';
const isWebClient = (req: Request) => req.headers['x-client'] === 'web';
const meta = (req: Request) => ({ userAgent: req.headers['user-agent'], ip: req.ip });

async function sessionPayload(req: Request, res: Response, userId: string, session: IssuedSession) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, include: meInclude });
  if (isWebClient(req)) {
    res.cookie(REFRESH_COOKIE, session.refreshToken, { httpOnly: true, secure: env.isProd, sameSite: 'strict', path: COOKIE_PATH, maxAge: REFRESH_TTL_DAYS * 86400_000 });
  }
  return {
    accessToken: session.accessToken,
    expiresIn: session.expiresIn,
    ...(isWebClient(req) ? {} : { refreshToken: session.refreshToken }),
    mfaSetupRequired: svc.mfaSetupRequired(user),
    user: toMeDto(user),
  };
}

const actorOf = (u: { id: string; role: string }) => ({ userId: u.id, role: u.role });

export const authController = {
  registerPatient: ({ body }: PublicCtxOf<typeof registerPatient>): Promise<ResOf<typeof registerPatient>> => svc.registerPatient(body),
  registerHospital: ({ body }: PublicCtxOf<typeof registerHospital>): Promise<ResOf<typeof registerHospital>> => svc.registerHospital(body.hospital, body.admin),

  async verifyEmail({ body, req }: PublicCtxOf<typeof verifyEmail>): Promise<ResOf<typeof verifyEmail>> {
    const user = await svc.verifyEmail(body.email, body.code);
    await audit(req, { action: 'auth.email.verified', resourceType: 'user', resourceId: user.id }, actorOf(user));
    return { ok: true };
  },

  async resendVerification({ body }: PublicCtxOf<typeof resendVerification>): Promise<ResOf<typeof resendVerification>> {
    await svc.resendVerification(body.email);
    return { ok: true };
  },

  async login({ body, req, res }: PublicCtxOf<typeof login>): Promise<ResOf<typeof login>> {
    const r = await svc.login(body.email, body.password, meta(req));
    if ('failedFor' in r) {
      if (r.failedFor) await audit(req, { action: 'auth.login.failed', resourceType: 'user', resourceId: r.failedFor.id }, actorOf(r.failedFor));
      throw unauthorized('Incorrect email or password');
    }
    if ('mfaToken' in r && r.mfaToken) return { mfaRequired: true, mfaToken: r.mfaToken };
    if (!('session' in r) || !r.session) throw unauthorized();
    await audit(req, { action: 'auth.login', resourceType: 'user', resourceId: r.user.id }, actorOf(r.user));
    return { mfaRequired: false, ...(await sessionPayload(req, res, r.user.id, r.session)) };
  },

  async loginMfa({ body, req, res }: PublicCtxOf<typeof loginMfa>): Promise<ResOf<typeof loginMfa>> {
    const r = await svc.loginMfa(body.mfaToken, body, meta(req));
    if (r.failed) {
      await audit(req, { action: 'auth.mfa.failed', resourceType: 'user', resourceId: r.user.id }, actorOf(r.user));
      throw badRequest(r.usedRecovery ? 'That recovery code is incorrect or has already been used.' : 'That code is incorrect or has already been used.');
    }
    await audit(req, { action: 'auth.login', resourceType: 'user', resourceId: r.user.id, metadata: { mfa: r.via } }, actorOf(r.user));
    if (r.via === 'recovery') await audit(req, { action: 'auth.mfa.recovery_used', resourceType: 'user', resourceId: r.user.id, metadata: { left: r.recoveryCodesLeft } }, actorOf(r.user));
    return { ...(await sessionPayload(req, res, r.user.id, r.session)), recoveryCodesLeft: r.recoveryCodesLeft };
  },

  // ─── Two-step verification settings ───

  mfaStatus: ({ auth }: CtxOf<typeof mfaStatus>): Promise<ResOf<typeof mfaStatus>> => mfa.status(auth.userId),
  mfaSetup: ({ auth }: CtxOf<typeof mfaSetup>): Promise<ResOf<typeof mfaSetup>> => mfa.setup(auth.userId),

  async mfaEnable({ auth, body, req, res }: CtxOf<typeof mfaEnable>): Promise<ResOf<typeof mfaEnable>> {
    const r = await mfa.enable(auth, body.code, meta(req));
    await audit(req, { action: 'auth.mfa.enabled', resourceType: 'user', resourceId: auth.userId });
    return { ...(await sessionPayload(req, res, r.user.id, r.session)), recoveryCodes: r.recoveryCodes };
  },

  async mfaRecoveryCodes({ auth, body, req }: CtxOf<typeof mfaRecoveryCodes>): Promise<ResOf<typeof mfaRecoveryCodes>> {
    const r = await mfa.regenerateRecoveryCodes(auth.userId, body);
    if (r.usedRecovery) await audit(req, { action: 'auth.mfa.recovery_used', resourceType: 'user', resourceId: auth.userId });
    await audit(req, { action: 'auth.mfa.recovery_regenerated', resourceType: 'user', resourceId: auth.userId });
    return { recoveryCodes: r.recoveryCodes };
  },

  async mfaChangeStart({ auth, body, req }: CtxOf<typeof mfaChangeStart>): Promise<ResOf<typeof mfaChangeStart>> {
    const r = await mfa.changeStart(auth.userId, body);
    if (r.usedRecovery) await audit(req, { action: 'auth.mfa.recovery_used', resourceType: 'user', resourceId: auth.userId });
    return { otpauthUrl: r.otpauthUrl, secret: r.secret };
  },

  async mfaChangeConfirm({ auth, body, req }: CtxOf<typeof mfaChangeConfirm>): Promise<ResOf<typeof mfaChangeConfirm>> {
    await mfa.changeConfirm(auth, body.code);
    await audit(req, { action: 'auth.mfa.changed', resourceType: 'user', resourceId: auth.userId });
    return { ok: true };
  },

  async mfaDisable({ auth, body, req }: CtxOf<typeof mfaDisable>): Promise<ResOf<typeof mfaDisable>> {
    const r = await mfa.disable(auth, body);
    if (r.usedRecovery) await audit(req, { action: 'auth.mfa.recovery_used', resourceType: 'user', resourceId: auth.userId });
    await audit(req, { action: 'auth.mfa.disabled', resourceType: 'user', resourceId: auth.userId });
    return { ok: true };
  },

  // ─── Sessions ───

  async refresh({ body, req, res }: PublicCtxOf<typeof refresh>): Promise<ResOf<typeof refresh>> {
    const presented = body.refreshToken ?? (req.cookies?.[REFRESH_COOKIE] as string | undefined);
    if (!presented) throw unauthorized('Session expired. Please sign in again.');
    const session = await rotateRefreshToken(presented, meta(req));
    return sessionPayload(req, res, await svc.refreshOwner(session.refreshToken), session);
  },

  async logout({ auth, req, res }: CtxOf<typeof logout>): Promise<ResOf<typeof logout>> {
    await revokeFamily(auth.sessionId);
    res.clearCookie(REFRESH_COOKIE, { path: COOKIE_PATH });
    await audit(req, { action: 'auth.logout', resourceType: 'user', resourceId: auth.userId });
    return { ok: true };
  },

  async logoutAll({ auth, req, res }: CtxOf<typeof logout>): Promise<ResOf<typeof logout>> {
    await revokeAllForUser(auth.userId);
    res.clearCookie(REFRESH_COOKIE, { path: COOKIE_PATH });
    await audit(req, { action: 'auth.logout.all', resourceType: 'user', resourceId: auth.userId });
    return { ok: true };
  },

  // ─── Passwords ───

  async forgotPassword({ body }: PublicCtxOf<typeof forgotPassword>): Promise<ResOf<typeof forgotPassword>> {
    await svc.forgotPassword(body.email);
    return { ok: true };
  },

  async resetPassword({ body, req }: PublicCtxOf<typeof resetPassword>): Promise<ResOf<typeof resetPassword>> {
    const user = await svc.resetPassword(body.email, body.code, body.newPassword);
    await audit(req, { action: 'auth.password.reset', resourceType: 'user', resourceId: user.id }, actorOf(user));
    return { ok: true };
  },

  async changePassword({ auth, body, req }: CtxOf<typeof changePassword>): Promise<ResOf<typeof changePassword>> {
    await svc.changePassword(auth.userId, auth.sessionId, body.currentPassword, body.newPassword);
    await audit(req, { action: 'auth.password.change', resourceType: 'user', resourceId: auth.userId });
    return { ok: true };
  },

  // ─── Invitations ───

  async inviteInfo({ params }: PublicCtxOf<typeof inviteInfo>): Promise<ResOf<typeof inviteInfo>> {
    const { invite, accountExists } = await svc.inviteInfo(params.token);
    return { email: invite.email, firstName: invite.firstName, lastName: invite.lastName, role: invite.role, hospitalName: invite.hospital.name, accountExists };
  },

  async acceptInvite({ params, body, req }: PublicCtxOf<typeof acceptInvite>): Promise<ResOf<typeof acceptInvite>> {
    const { invite, user } = await svc.acceptInvite(params.token, body);
    await audit(req, { action: 'invite.accepted', resourceType: 'invite', resourceId: invite.id }, actorOf(user));
    return { ok: true };
  },

  async joinInvite({ auth, params, req }: CtxOf<typeof joinInvite>): Promise<ResOf<typeof joinInvite>> {
    const invite = await svc.joinInvite(auth.userId, params.token);
    await audit(req, { action: 'invite.joined', resourceType: 'invite', resourceId: invite.id, metadata: { hospitalId: invite.hospitalId } });
    return { ok: true, hospitalId: invite.hospitalId, hospitalName: invite.hospital.name };
  },
};
