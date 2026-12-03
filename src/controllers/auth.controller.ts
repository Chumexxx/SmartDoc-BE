import type { Request, Response } from 'express';
import { env } from '../config/env.js';
import type { CtxOf, PublicCtxOf } from '../models/handler-context.model.js';
import { REFRESH_TTL_DAYS } from '../services/token.service.js';
import { authService as svc, type SessionView } from '../services/auth.service.js';
import { mfaSettingsService as mfa } from '../services/mfa-settings.service.js';
import { signInService } from '../services/sign-in.service.js';
import { identityConfigured } from '../integrations/identity.js';
import type {
  linkSocial,
  magicLink,
  phoneStart,
  phoneVerify,
  signInOptions,
  socialSignIn,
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
} from '../dtos/auth.dto.js';

// ─── The one HTTP-only concern here: web clients keep the refresh token in an httpOnly cookie, native clients in the body ───

const REFRESH_COOKIE = 'sd_refresh';
const COOKIE_PATH = '/api/v1/auth';
const isWebClient = (req: Request) => req.headers['x-client'] === 'web';

function deliver(req: Request, res: Response, s: SessionView) {
  if (!isWebClient(req)) return s;
  res.cookie(REFRESH_COOKIE, s.refreshToken, { httpOnly: true, secure: env.isProd, sameSite: 'strict', path: COOKIE_PATH, maxAge: REFRESH_TTL_DAYS * 86400_000 });
  const { refreshToken: _sent, ...rest } = s;
  return rest;
}
const clearRefreshCookie = (res: Response) => res.clearCookie(REFRESH_COOKIE, { path: COOKIE_PATH });

export const authController = {
  registerPatient: ({ body }: PublicCtxOf<typeof registerPatient>) => svc.registerPatient(body),
  registerHospital: ({ body }: PublicCtxOf<typeof registerHospital>) => svc.registerHospital(body.hospital, body.admin),
  verifyEmail: ({ meta, body }: PublicCtxOf<typeof verifyEmail>) => svc.verifyEmail(meta, body.email, body.code),
  resendVerification: ({ body }: PublicCtxOf<typeof resendVerification>) => svc.resendVerification(body.email),

  // Sign-in
  async login({ meta, body, req, res }: PublicCtxOf<typeof login>) {
    const r = await svc.login(meta, body.email, body.password);
    return r.mfaRequired ? r : { mfaRequired: false as const, ...deliver(req, res, r.session) };
  },
  // Patients: phone number + code, one-time links from WhatsApp, Google and Apple.
  signInOptions: (_ctx: PublicCtxOf<typeof signInOptions>) => ({
    google: identityConfigured('google'),
    apple: identityConfigured('apple'),
    phone: true,
    whatsappNumber: env.WHATSAPP_DISPLAY_NUMBER || null,
  }),
  phoneStart: ({ body }: PublicCtxOf<typeof phoneStart>) => signInService.startPhone(body.phone),
  async phoneVerify({ meta, body, req, res }: PublicCtxOf<typeof phoneVerify>) {
    const r = await signInService.verifyPhone(meta, body.phone, body.code);
    return r.mfaRequired ? r : { mfaRequired: false as const, ...deliver(req, res, r.session) };
  },
  async magicLink({ meta, body, req, res }: PublicCtxOf<typeof magicLink>) {
    const r = await signInService.useMagicLink(meta, body.token);
    return r.mfaRequired ? r : { mfaRequired: false as const, ...deliver(req, res, r.session) };
  },
  async social({ meta, params, body, req, res }: PublicCtxOf<typeof socialSignIn>) {
    const r = await signInService.social(meta, params.provider, body);
    return r.mfaRequired ? r : { mfaRequired: false as const, ...deliver(req, res, r.session) };
  },
  linkSocial: ({ auth, meta, params, body }: CtxOf<typeof linkSocial>) => signInService.linkSocial(auth, meta, params.provider, body.idToken),
  async loginMfa({ meta, body, req, res }: PublicCtxOf<typeof loginMfa>) {
    const r = await svc.loginMfa(meta, body.mfaToken, body);
    return { ...deliver(req, res, r.session), recoveryCodesLeft: r.recoveryCodesLeft };
  },

  // Two-step verification settings
  mfaStatus: ({ auth }: CtxOf<typeof mfaStatus>) => mfa.status(auth.userId),
  mfaSetup: ({ auth }: CtxOf<typeof mfaSetup>) => mfa.setup(auth.userId),
  async mfaEnable({ auth, meta, body, req, res }: CtxOf<typeof mfaEnable>) {
    const r = await mfa.enable(auth, meta, body.code);
    return { ...deliver(req, res, r.session), recoveryCodes: r.recoveryCodes };
  },
  mfaRecoveryCodes: ({ auth, meta, body }: CtxOf<typeof mfaRecoveryCodes>) => mfa.regenerateRecoveryCodes(meta, auth.userId, body),
  mfaChangeStart: ({ auth, meta, body }: CtxOf<typeof mfaChangeStart>) => mfa.changeStart(meta, auth.userId, body),
  mfaChangeConfirm: ({ auth, meta, body }: CtxOf<typeof mfaChangeConfirm>) => mfa.changeConfirm(auth, meta, body.code),
  mfaDisable: ({ auth, meta, body }: CtxOf<typeof mfaDisable>) => mfa.disable(auth, meta, body),

  // Sessions
  refresh: async ({ meta, body, req, res }: PublicCtxOf<typeof refresh>) =>
    deliver(req, res, await svc.refresh(meta, body.refreshToken ?? (req.cookies?.[REFRESH_COOKIE] as string | undefined))),
  async logout({ auth, meta, res }: CtxOf<typeof logout>) {
    clearRefreshCookie(res);
    return svc.logout(meta, auth);
  },
  async logoutAll({ auth, meta, res }: CtxOf<typeof logout>) {
    clearRefreshCookie(res);
    return svc.logoutEverywhere(meta, auth);
  },

  // Passwords
  forgotPassword: ({ body }: PublicCtxOf<typeof forgotPassword>) => svc.forgotPassword(body.email),
  resetPassword: ({ meta, body }: PublicCtxOf<typeof resetPassword>) => svc.resetPassword(meta, body.email, body.code, body.newPassword),
  changePassword: ({ auth, meta, body }: CtxOf<typeof changePassword>) => svc.changePassword(meta, auth.userId, auth.sessionId, body.currentPassword, body.newPassword),

  // Invitations
  inviteInfo: ({ params }: PublicCtxOf<typeof inviteInfo>) => svc.inviteInfo(params.token),
  acceptInvite: ({ meta, params, body }: PublicCtxOf<typeof acceptInvite>) => svc.acceptInvite(meta, params.token, body),
  joinInvite: ({ auth, meta, params }: CtxOf<typeof joinInvite>) => svc.joinInvite(meta, auth.userId, params.token),
};
