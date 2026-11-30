import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../core/database/prisma.js';
import { defineRoute, okResponse } from '../../core/http/define-route.js';
import { badRequest, conflict, forbidden, notFound, tooMany, unauthorized } from '../../core/errors/app-error.js';
import { authLimiter, otpLimiter } from '../../core/http/rate-limit.js';
import { hashPassword, passwordSchema, verifyPassword } from './password.service.js';
import { consumeOtp, createOtp } from './otp.service.js';
import { clearMfa, issueRecoveryCodes, newMfaSecret, recoveryCodesLeft, verifySecondFactor, verifyTotpOnce } from './mfa.service.js';
import { MFA_RECOMMENDED_ROLES, MFA_REQUIRED_ROLES } from '../../core/access/permissions.js';
import {
  issueSession,
  revokeAllForUser,
  revokeFamily,
  rotateRefreshToken,
  signPurposeToken,
  verifyPurposeToken,
  REFRESH_TTL_DAYS,
  type IssuedSession,
} from './token.service.js';
import { sendEmail } from '../../integrations/email.js';
import { sha256 } from '../../core/security/crypto.js';
import { env } from '../../config/env.js';
import { audit } from '../audit/audit.service.js';
import { joinHospital } from '../hospitals/membership.service.js';
import { notify } from '../notifications/notification.service.js';
import { languageEnum, meDto, meInclude, toMeDto } from '../users/user.dto.js';

export const authRouter = Router();
const M = '/auth';
authRouter.use(authLimiter);

const REFRESH_COOKIE = 'sd_refresh';
const email = z.email().max(254).transform((v) => v.toLowerCase().trim());
const nigerianPhone = z
  .string()
  .trim()
  .regex(/^\+?[0-9]{10,15}$/, 'Enter a valid phone number')
  .transform((v) => (v.startsWith('0') && v.length === 11 ? `+234${v.slice(1)}` : v.startsWith('+') ? v : `+${v}`));
const name = z.string().trim().min(1).max(100);

const sessionResponse = z.object({
  accessToken: z.string(),
  expiresIn: z.number(),
  /** Only returned to native clients. Web clients receive it as an httpOnly cookie instead. */
  refreshToken: z.string().optional(),
  mfaSetupRequired: z.boolean(),
  user: meDto,
});

const isWebClient = (req: Request) => req.headers['x-client'] === 'web';
const meta = (req: Request) => ({ userAgent: req.headers['user-agent'], ip: req.ip });

async function sessionPayload(req: Request, res: Response, userId: string, session: IssuedSession) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, include: meInclude });
  if (isWebClient(req)) {
    res.cookie(REFRESH_COOKIE, session.refreshToken, {
      httpOnly: true,
      secure: env.isProd,
      sameSite: 'strict',
      path: '/api/v1/auth',
      maxAge: REFRESH_TTL_DAYS * 86400_000,
    });
  }
  return {
    accessToken: session.accessToken,
    expiresIn: session.expiresIn,
    ...(isWebClient(req) ? {} : { refreshToken: session.refreshToken }),
    mfaSetupRequired: MFA_REQUIRED_ROLES.has(user.role) && !user.mfaEnabledAt,
    user: toMeDto(user),
  };
}

async function sendVerificationCode(userId: string, to: string, firstName: string) {
  const code = await createOtp(userId, 'EMAIL_VERIFY');
  await sendEmail({
    to,
    subject: 'Your SmartDoc verification code',
    text: `Hi ${firstName},\n\nYour SmartDoc verification code is ${code}. It expires in 30 minutes.\n\nIf you didn't create a SmartDoc account, you can ignore this email.`,
  });
}

// ─── Registration ───────────────────────────────────────────────────────────

const registeredResponse = z.object({ email: z.string(), message: z.string() });
const REGISTERED_MESSAGE = 'Check your email for a 6-digit verification code.';

/**
 * Registration never reveals whether an email is already registered: an existing account owner gets
 * a "someone tried to sign up with your email" notice instead, and the API answers identically.
 */
async function handleExistingEmail(address: string) {
  await sendEmail({
    to: address,
    subject: 'SmartDoc sign-up attempt',
    text: 'Someone tried to create a SmartDoc account with this email address. If it was you, sign in instead or reset your password.\n\nIf it wasn\'t you, no action is needed.',
  });
}

defineRoute(authRouter, M, {
  method: 'post',
  path: '/register/patient',
  summary: 'Create a patient account',
  tags: ['Auth'],
  public: true,
  status: 201,
  body: z.object({
    email,
    password: passwordSchema,
    firstName: name,
    lastName: name,
    phone: nigerianPhone.optional(),
    preferredLanguage: languageEnum.default('en'),
    /** NDPA 2023: explicit consent to processing of health data is required to register. */
    acceptDataProcessing: z.literal(true, { error: 'You must accept the privacy notice to continue' }),
  }),
  response: registeredResponse,
  handler: async ({ body }) => {
    const existing = await prisma.user.findUnique({ where: { email: body.email } });
    if (existing) {
      await handleExistingEmail(body.email);
      return { email: body.email, message: REGISTERED_MESSAGE };
    }
    if (body.phone && (await prisma.user.findUnique({ where: { phone: body.phone } }))) {
      throw conflict('This phone number is already linked to an account');
    }
    const user = await prisma.user.create({
      data: {
        email: body.email,
        phone: body.phone,
        passwordHash: await hashPassword(body.password),
        role: 'PATIENT',
        firstName: body.firstName,
        lastName: body.lastName,
        preferredLanguage: body.preferredLanguage,
        patientProfile: { create: { dataProcessingConsentAt: new Date() } },
      },
    });
    await sendVerificationCode(user.id, user.email, user.firstName);
    return { email: user.email, message: REGISTERED_MESSAGE };
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/register/hospital',
  summary: 'Register a hospital and its first administrator (hospital starts unverified)',
  tags: ['Auth'],
  public: true,
  status: 201,
  body: z.object({
    hospital: z.object({
      name: z.string().trim().min(2).max(200),
      registrationNumber: z.string().trim().min(3).max(60),
      email,
      phone: nigerianPhone.optional(),
      address: z.string().trim().max(300).optional(),
      city: z.string().trim().max(100).optional(),
      state: z.string().trim().max(100).optional(),
      website: z.url().max(255).optional(),
      description: z.string().trim().max(2000).optional(),
      specialties: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
      emergencyServices: z.boolean().default(false),
      bedCapacity: z.number().int().min(0).max(100000).optional(),
      accreditation: z.string().trim().max(255).optional(),
    }),
    admin: z.object({
      email,
      password: passwordSchema,
      firstName: name,
      lastName: name,
      phone: nigerianPhone.optional(),
    }),
    acceptTerms: z.literal(true, { error: 'You must accept the terms to continue' }),
  }),
  response: registeredResponse,
  handler: async ({ body }) => {
    if (await prisma.hospital.findUnique({ where: { registrationNumber: body.hospital.registrationNumber } })) {
      throw conflict('A hospital with this registration number is already registered');
    }
    if (await prisma.user.findUnique({ where: { email: body.admin.email } })) {
      await handleExistingEmail(body.admin.email);
      return { email: body.admin.email, message: REGISTERED_MESSAGE };
    }
    const user = await prisma.$transaction(async (tx) => {
      const hospital = await tx.hospital.create({ data: { ...body.hospital } });
      return tx.user.create({
        data: {
          email: body.admin.email,
          phone: body.admin.phone,
          passwordHash: await hashPassword(body.admin.password),
          role: 'HOSPITAL',
          firstName: body.admin.firstName,
          lastName: body.admin.lastName,
          memberships: { create: { hospitalId: hospital.id, role: 'ADMIN' } },
        },
      });
    });
    await sendVerificationCode(user.id, user.email, user.firstName);
    return { email: user.email, message: REGISTERED_MESSAGE };
  },
});

// ─── Email verification ─────────────────────────────────────────────────────

defineRoute(authRouter, M, {
  method: 'post',
  path: '/verify-email',
  summary: 'Verify an email address with the 6-digit code',
  tags: ['Auth'],
  public: true,
  middleware: [otpLimiter],
  body: z.object({ email, code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code') }),
  response: okResponse,
  handler: async ({ body, req }) => {
    const user = await prisma.user.findUnique({ where: { email: body.email } });
    if (!user || user.emailVerifiedAt) throw badRequest('This code has expired. Request a new one.');
    await consumeOtp(user.id, 'EMAIL_VERIFY', body.code);
    await prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date(), status: 'ACTIVE' } });
    await audit(req, { action: 'auth.email.verified', resourceType: 'user', resourceId: user.id }, { userId: user.id, role: user.role });
    return { ok: true as const };
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/verify-email/resend',
  summary: 'Send a new verification code (always succeeds, to avoid revealing accounts)',
  tags: ['Auth'],
  public: true,
  middleware: [otpLimiter],
  body: z.object({ email }),
  response: okResponse,
  handler: async ({ body }) => {
    const user = await prisma.user.findUnique({ where: { email: body.email } });
    if (user && !user.emailVerifiedAt) {
      try {
        await sendVerificationCode(user.id, user.email, user.firstName);
      } catch (err) {
        // Cooldown errors are swallowed so the response stays uniform.
        if (!(err instanceof Error && 'status' in err && (err as { status: number }).status === 429)) throw err;
      }
    }
    return { ok: true as const };
  },
});

// ─── Sign in ────────────────────────────────────────────────────────────────

const LOCK_AFTER = 5;
const LOCK_MINUTES = 15;

const loginResponse = z.union([
  sessionResponse.extend({ mfaRequired: z.literal(false) }),
  z.object({ mfaRequired: z.literal(true), mfaToken: z.string() }),
]);

defineRoute(authRouter, M, {
  method: 'post',
  path: '/login',
  summary: 'Sign in with email and password',
  tags: ['Auth'],
  public: true,
  body: z.object({ email, password: z.string().min(1).max(128) }),
  response: loginResponse,
  handler: async ({ body, req, res }) => {
    const user = await prisma.user.findUnique({ where: { email: body.email } });
    if (user?.lockedUntil && user.lockedUntil > new Date()) {
      throw tooMany(`Too many failed attempts. Try again after ${user.lockedUntil.toLocaleTimeString('en-NG')}.`);
    }
    const ok = await verifyPassword(user?.passwordHash, body.password);
    if (!user || !ok) {
      if (user) {
        const fails = user.failedLoginCount + 1;
        await prisma.user.update({
          where: { id: user.id },
          data: {
            failedLoginCount: fails >= LOCK_AFTER ? 0 : fails,
            lockedUntil: fails >= LOCK_AFTER ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null,
          },
        });
        await audit(req, { action: 'auth.login.failed', resourceType: 'user', resourceId: user.id }, { userId: user.id, role: user.role });
      }
      throw unauthorized('Incorrect email or password');
    }
    if (!user.emailVerifiedAt) {
      throw badRequest('Verify your email before signing in', { code: 'EMAIL_NOT_VERIFIED', email: user.email });
    }
    if (user.status !== 'ACTIVE') throw unauthorized('This account is not active. Contact support.');

    await prisma.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null } });

    if (user.mfaEnabledAt) {
      return { mfaRequired: true as const, mfaToken: signPurposeToken(user.id, 'mfa-login', 5 * 60) };
    }
    // The session's mfa claim means a second factor was actually used. Roles listed in MFA_REQUIRED_ROLES
    // without one are limited to the MFA-setup routes; for everyone else it's a recommendation.
    const session = await issueSession(user, false, meta(req));
    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    await audit(req, { action: 'auth.login', resourceType: 'user', resourceId: user.id }, { userId: user.id, role: user.role });
    return { mfaRequired: false as const, ...(await sessionPayload(req, res, user.id, session)) };
  },
});

const secondFactor = z
  .object({
    code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code').optional(),
    recoveryCode: z.string().trim().min(10).max(20).optional(),
  })
  .refine((v) => !!v.code !== !!v.recoveryCode, 'Enter an authenticator code or a recovery code');

/** Re-authentication for sensitive changes: the password AND a second factor. */
const reauth = z.object({ password: z.string().min(1).max(128), code: z.string().trim().optional(), recoveryCode: z.string().trim().optional() });

async function assertReauth(userId: string, body: z.infer<typeof reauth>, req: Request) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  if (!(await verifyPassword(user.passwordHash, body.password))) throw badRequest('Your password is incorrect');
  if (!user.mfaEnabledAt) throw badRequest('Two-step verification is not on');
  const via = await verifySecondFactor(user, body);
  if (!via) throw badRequest('That code is incorrect or has already been used');
  if (via === 'recovery') await audit(req, { action: 'auth.mfa.recovery_used', resourceType: 'user', resourceId: user.id });
  return user;
}

async function securityEmail(user: { email: string; firstName: string }, subject: string, what: string) {
  await sendEmail({
    to: user.email,
    subject,
    text: `Hi ${user.firstName},\n\n${what}\n\nIf this wasn't you, reset your password immediately and contact SmartDoc support.`,
  });
}

defineRoute(authRouter, M, {
  method: 'post',
  path: '/login/mfa',
  summary: 'Complete sign-in with an authenticator code or a one-time recovery code',
  tags: ['Auth'],
  public: true,
  middleware: [otpLimiter],
  body: z.object({ mfaToken: z.string() }).and(secondFactor),
  response: sessionResponse.extend({ recoveryCodesLeft: z.number().nullable() }),
  handler: async ({ body, req, res }) => {
    const userId = verifyPurposeToken(body.mfaToken, 'mfa-login');
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user?.mfaSecretEnc || !user.mfaEnabledAt || user.status !== 'ACTIVE') throw unauthorized();
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw tooMany(`Too many failed attempts. Try again after ${user.lockedUntil.toLocaleTimeString('en-NG')}.`);
    }
    const via = await verifySecondFactor(user, body);
    if (!via) {
      const fails = user.mfaFailedCount + 1;
      await prisma.user.update({
        where: { id: user.id },
        data: { mfaFailedCount: fails >= LOCK_AFTER ? 0 : fails, lockedUntil: fails >= LOCK_AFTER ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null },
      });
      await audit(req, { action: 'auth.mfa.failed', resourceType: 'user', resourceId: user.id }, { userId: user.id, role: user.role });
      throw badRequest(body.recoveryCode ? 'That recovery code is incorrect or has already been used.' : 'That code is incorrect or has already been used.');
    }
    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date(), mfaFailedCount: 0 } });
    const session = await issueSession(user, true, meta(req));
    await audit(req, { action: 'auth.login', resourceType: 'user', resourceId: user.id, metadata: { mfa: via } }, { userId: user.id, role: user.role });
    let left: number | null = null;
    if (via === 'recovery') {
      left = await recoveryCodesLeft(user.id);
      await audit(req, { action: 'auth.mfa.recovery_used', resourceType: 'user', resourceId: user.id, metadata: { left } }, { userId: user.id, role: user.role });
      await securityEmail(user, 'A SmartDoc recovery code was used', `Someone signed in to your SmartDoc account with one of your recovery codes. You have ${left} left. If you've lost your authenticator, change it from Account → Security, and create new recovery codes.`);
    }
    return { ...(await sessionPayload(req, res, user.id, session)), recoveryCodesLeft: left };
  },
});

// ─── Two-step verification: set up, manage, turn off ───────────────────────

defineRoute(authRouter, M, {
  method: 'get',
  path: '/mfa',
  summary: 'Your two-step verification status',
  tags: ['Auth'],
  allowWithoutMfa: true,
  response: z.object({ enabled: z.boolean(), enabledAt: z.string().nullable(), required: z.boolean(), recommended: z.boolean(), recoveryCodesLeft: z.number() }),
  handler: async ({ auth }) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
    return {
      enabled: !!user.mfaEnabledAt,
      enabledAt: user.mfaEnabledAt?.toISOString() ?? null,
      required: MFA_REQUIRED_ROLES.has(user.role),
      recommended: MFA_RECOMMENDED_ROLES.has(user.role),
      recoveryCodesLeft: user.mfaEnabledAt ? await recoveryCodesLeft(user.id) : 0,
    };
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/mfa/setup',
  summary: 'Start authenticator-app setup; returns the secret to show as a QR code',
  tags: ['Auth'],
  allowWithoutMfa: true,
  response: z.object({ otpauthUrl: z.string(), secret: z.string() }),
  handler: async ({ auth }) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
    if (user.mfaEnabledAt) throw conflict('Two-step verification is already on. To move to a new phone, use "Change authenticator".');
    const { secret, secretEnc, otpauthUrl } = newMfaSecret(user.email);
    await prisma.user.update({ where: { id: user.id }, data: { mfaSecretEnc: secretEnc, mfaLastStep: null } });
    return { otpauthUrl, secret };
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/mfa/enable',
  summary: 'Confirm authenticator setup with a code; returns a verified session and 10 one-time recovery codes (shown once)',
  tags: ['Auth'],
  allowWithoutMfa: true,
  body: z.object({ code: z.string().regex(/^\d{6}$/) }),
  response: sessionResponse.extend({ recoveryCodes: z.array(z.string()) }),
  handler: async ({ auth, body, req, res }) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
    if (!user.mfaSecretEnc) throw badRequest('Start setup first');
    if (user.mfaEnabledAt) throw conflict('Two-step verification is already on');
    if (!(await verifyTotpOnce(user, body.code))) throw badRequest('That code is incorrect.');
    await prisma.user.update({ where: { id: user.id }, data: { mfaEnabledAt: new Date() } });
    const recoveryCodes = await issueRecoveryCodes(user.id);
    await revokeFamily(auth.sessionId);
    await audit(req, { action: 'auth.mfa.enabled', resourceType: 'user', resourceId: user.id });
    await securityEmail(user, 'Two-step verification is on', 'Two-step verification was turned on for your SmartDoc account. Keep your recovery codes somewhere safe.');
    const session = await issueSession(user, true, meta(req));
    return { ...(await sessionPayload(req, res, user.id, session)), recoveryCodes };
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/mfa/recovery-codes',
  summary: 'Create a new set of recovery codes (the old ones stop working). Needs your password and a code.',
  tags: ['Auth'],
  body: reauth,
  response: z.object({ recoveryCodes: z.array(z.string()) }),
  handler: async ({ auth, body, req }) => {
    const user = await assertReauth(auth.userId, body, req);
    const recoveryCodes = await issueRecoveryCodes(user.id);
    await audit(req, { action: 'auth.mfa.recovery_regenerated', resourceType: 'user', resourceId: user.id });
    await securityEmail(user, 'New SmartDoc recovery codes', 'New recovery codes were created for your SmartDoc account. Your old codes no longer work.');
    return { recoveryCodes };
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/mfa/change/start',
  summary: 'Move two-step verification to a new authenticator: confirm with your password and a current (or recovery) code, then scan the new QR code',
  tags: ['Auth'],
  body: reauth,
  response: z.object({ otpauthUrl: z.string(), secret: z.string() }),
  handler: async ({ auth, body, req }) => {
    const user = await assertReauth(auth.userId, body, req);
    const { secret, secretEnc, otpauthUrl } = newMfaSecret(user.email);
    await prisma.user.update({ where: { id: user.id }, data: { mfaPendingSecretEnc: secretEnc } });
    return { otpauthUrl, secret };
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/mfa/change/confirm',
  summary: 'Finish moving to the new authenticator with a code from it; the old authenticator stops working',
  tags: ['Auth'],
  body: z.object({ code: z.string().regex(/^\d{6}$/) }),
  response: okResponse,
  handler: async ({ auth, body, req }) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
    if (!user.mfaPendingSecretEnc) throw badRequest('Start the change first');
    // Steps are per secret, so reset the replay guard for the new one before checking it.
    await prisma.user.update({ where: { id: user.id }, data: { mfaLastStep: null } });
    if (!(await verifyTotpOnce(user, body.code, user.mfaPendingSecretEnc))) throw badRequest('That code is incorrect. Check the new authenticator and try again.');
    await prisma.user.update({ where: { id: user.id }, data: { mfaSecretEnc: user.mfaPendingSecretEnc, mfaPendingSecretEnc: null } });
    await prisma.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null, familyId: { not: auth.sessionId } }, data: { revokedAt: new Date() } });
    await audit(req, { action: 'auth.mfa.changed', resourceType: 'user', resourceId: user.id });
    await securityEmail(user, 'Your SmartDoc authenticator was changed', 'Two-step verification on your SmartDoc account now uses a new authenticator app. Other devices were signed out.');
    return { ok: true as const };
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/mfa/disable',
  summary: 'Turn off two-step verification (needs your password and a code). Not allowed where your role requires it.',
  tags: ['Auth'],
  body: reauth,
  response: okResponse,
  handler: async ({ auth, body, req }) => {
    if (MFA_REQUIRED_ROLES.has(auth.role)) throw forbidden('Two-step verification is required for your account type and cannot be turned off.');
    const user = await assertReauth(auth.userId, body, req);
    await clearMfa(user.id);
    await audit(req, { action: 'auth.mfa.disabled', resourceType: 'user', resourceId: user.id });
    await securityEmail(user, 'Two-step verification is off', 'Two-step verification was turned off for your SmartDoc account. We recommend turning it back on from Account → Security.');
    return { ok: true as const };
  },
});

// ─── Session lifecycle ──────────────────────────────────────────────────────

defineRoute(authRouter, M, {
  method: 'post',
  path: '/refresh',
  summary: 'Exchange a refresh token for a new access token (rotates the refresh token)',
  tags: ['Auth'],
  public: true,
  body: z.object({ refreshToken: z.string().optional() }),
  response: sessionResponse,
  handler: async ({ body, req, res }) => {
    const presented = body.refreshToken ?? (req.cookies?.[REFRESH_COOKIE] as string | undefined);
    if (!presented) throw unauthorized('Session expired. Please sign in again.');
    const session = await rotateRefreshToken(presented, meta(req));
    const row = await prisma.refreshToken.findUniqueOrThrow({ where: { tokenHash: sha256(session.refreshToken) } });
    return sessionPayload(req, res, row.userId, session);
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/logout',
  summary: 'Sign out this device',
  tags: ['Auth'],
  allowWithoutMfa: true,
  response: okResponse,
  handler: async ({ auth, req, res }) => {
    await revokeFamily(auth.sessionId);
    res.clearCookie(REFRESH_COOKIE, { path: '/api/v1/auth' });
    await audit(req, { action: 'auth.logout', resourceType: 'user', resourceId: auth.userId });
    return { ok: true as const };
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/logout-all',
  summary: 'Sign out every device',
  tags: ['Auth'],
  allowWithoutMfa: true,
  response: okResponse,
  handler: async ({ auth, req, res }) => {
    await revokeAllForUser(auth.userId);
    res.clearCookie(REFRESH_COOKIE, { path: '/api/v1/auth' });
    await audit(req, { action: 'auth.logout.all', resourceType: 'user', resourceId: auth.userId });
    return { ok: true as const };
  },
});

// ─── Passwords ──────────────────────────────────────────────────────────────

defineRoute(authRouter, M, {
  method: 'post',
  path: '/password/forgot',
  summary: 'Email a password-reset code (always succeeds)',
  tags: ['Auth'],
  public: true,
  middleware: [otpLimiter],
  body: z.object({ email }),
  response: okResponse,
  handler: async ({ body }) => {
    const user = await prisma.user.findUnique({ where: { email: body.email } });
    if (user && user.status === 'ACTIVE') {
      try {
        const code = await createOtp(user.id, 'PASSWORD_RESET');
        await sendEmail({
          to: user.email,
          subject: 'Reset your SmartDoc password',
          text: `Hi ${user.firstName},\n\nYour password reset code is ${code}. It expires in 15 minutes.\n\nIf you didn't ask to reset your password, ignore this email — your password won't change.`,
        });
      } catch (err) {
        if (!(err instanceof Error && 'status' in err && (err as { status: number }).status === 429)) throw err;
      }
    }
    return { ok: true as const };
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/password/reset',
  summary: 'Set a new password using the emailed code; signs out every device',
  tags: ['Auth'],
  public: true,
  middleware: [otpLimiter],
  body: z.object({ email, code: z.string().regex(/^\d{6}$/), newPassword: passwordSchema }),
  response: okResponse,
  handler: async ({ body, req }) => {
    const user = await prisma.user.findUnique({ where: { email: body.email } });
    if (!user) throw badRequest('This code has expired. Request a new one.');
    await consumeOtp(user.id, 'PASSWORD_RESET', body.code);
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await hashPassword(body.newPassword), failedLoginCount: 0, lockedUntil: null },
    });
    await revokeAllForUser(user.id);
    await audit(req, { action: 'auth.password.reset', resourceType: 'user', resourceId: user.id }, { userId: user.id, role: user.role });
    return { ok: true as const };
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/password/change',
  summary: 'Change password while signed in; signs out other devices',
  tags: ['Auth'],
  body: z.object({ currentPassword: z.string().min(1), newPassword: passwordSchema }),
  response: okResponse,
  handler: async ({ auth, body, req }) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
    if (!(await verifyPassword(user.passwordHash, body.currentPassword))) throw badRequest('Current password is incorrect');
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(body.newPassword) } });
    await prisma.refreshToken.updateMany({
      where: { userId: user.id, revokedAt: null, familyId: { not: auth.sessionId } },
      data: { revokedAt: new Date() },
    });
    await audit(req, { action: 'auth.password.change', resourceType: 'user', resourceId: user.id });
    return { ok: true as const };
  },
});

// ─── Invites (doctors and administrators join a hospital) ─────────────────

const inviteInfo = z.object({
  email: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  role: z.enum(['ADMIN', 'DOCTOR']),
  hospitalName: z.string(),
  /** The invitee already has a SmartDoc account: they sign in and join instead of creating one */
  accountExists: z.boolean(),
});

async function findLiveInvite(token: string) {
  const invite = await prisma.invite.findUnique({ where: { tokenHash: sha256(token) }, include: { hospital: true } });
  if (!invite || invite.acceptedAt || invite.revokedAt || invite.expiresAt < new Date()) {
    throw notFound('Invitation');
  }
  return invite;
}

defineRoute(authRouter, M, {
  method: 'get',
  path: '/invites/:token',
  summary: 'Look up an invitation before accepting it',
  tags: ['Auth'],
  public: true,
  params: z.object({ token: z.string().min(20).max(200) }),
  response: inviteInfo,
  handler: async ({ params }) => {
    const invite = await findLiveInvite(params.token);
    return {
      email: invite.email,
      firstName: invite.firstName,
      lastName: invite.lastName,
      role: invite.role,
      hospitalName: invite.hospital.name,
      accountExists: !!(await prisma.user.findUnique({ where: { email: invite.email }, select: { id: true } })),
    };
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/invites/:token/accept',
  summary: 'Accept a hospital invitation and create the account',
  tags: ['Auth'],
  public: true,
  params: z.object({ token: z.string().min(20).max(200) }),
  body: z.object({
    password: passwordSchema,
    phone: nigerianPhone.optional(),
    // Required for doctors — checked by the hospital/admin before the doctor can see patients.
    mdcnLicenseNumber: z.string().trim().min(3).max(40).optional(),
    specialty: z.string().trim().max(100).optional(),
    acceptTerms: z.literal(true),
  }),
  response: okResponse,
  handler: async ({ params, body, req }) => {
    const invite = await findLiveInvite(params.token);
    if (invite.role === 'DOCTOR' && !body.mdcnLicenseNumber) throw badRequest('Your MDCN licence number is required');

    const existing = await prisma.user.findUnique({ where: { email: invite.email } });
    if (existing) throw conflict('You already have a SmartDoc account. Sign in, then open the invitation link again to join.');

    // Doctors get the DOCTOR role; the people who run a hospital account are HOSPITAL users (membership ADMIN).
    const role = invite.role === 'DOCTOR' ? 'DOCTOR' : 'HOSPITAL';
    const user = await prisma.$transaction(async (tx) => {
      const u = await tx.user.create({
        data: {
          email: invite.email,
          phone: body.phone,
          passwordHash: await hashPassword(body.password),
          role,
          status: 'ACTIVE',
          emailVerifiedAt: new Date(), // the invite link proves control of the address
          firstName: invite.firstName,
          lastName: invite.lastName,
          memberships: { create: { hospitalId: invite.hospitalId, role: invite.role } },
          ...(role === 'DOCTOR'
            ? { doctorProfile: { create: { mdcnLicenseNumber: body.mdcnLicenseNumber!, specialty: body.specialty ?? invite.specialty } } }
            : {}),
        },
      });
      await tx.invite.update({ where: { id: invite.id }, data: { acceptedAt: new Date() } });
      return u;
    });
    await audit(req, { action: 'invite.accepted', resourceType: 'invite', resourceId: invite.id }, { userId: user.id, role: user.role });
    return { ok: true as const };
  },
});

defineRoute(authRouter, M, {
  method: 'post',
  path: '/invites/:token/join',
  summary: 'Join a hospital with the account you are signed in to (e.g. a doctor moving to, or adding, another hospital)',
  tags: ['Auth'],
  allowWithoutMfa: true,
  params: z.object({ token: z.string().min(20).max(200) }),
  response: z.object({ ok: z.literal(true), hospitalId: z.string(), hospitalName: z.string() }),
  handler: async ({ auth, params, req }) => {
    const invite = await findLiveInvite(params.token);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
    // 404 rather than 403: don't confirm the invite exists to someone it wasn't sent to.
    if (user.email !== invite.email) throw notFound('Invitation');
    if (invite.role === 'DOCTOR' && user.role !== 'DOCTOR') throw badRequest('This invitation is for a doctor account');
    if (invite.role === 'ADMIN' && user.role !== 'HOSPITAL') throw badRequest('This invitation is for a hospital administrator account');
    await joinHospital(user.id, invite.hospitalId, invite.role);
    await prisma.invite.update({ where: { id: invite.id }, data: { acceptedAt: new Date() } });
    await audit(req, { action: 'invite.joined', resourceType: 'invite', resourceId: invite.id, metadata: { hospitalId: invite.hospitalId } });
    const admins = await prisma.hospitalMembership.findMany({ where: { hospitalId: invite.hospitalId, role: 'ADMIN', active: true, userId: { not: user.id } }, select: { userId: true } });
    await notify(admins.map((a) => a.userId), { type: 'membership.joined', title: `${user.firstName} ${user.lastName} joined ${invite.hospital.name}`, body: invite.role === 'DOCTOR' ? 'They can now take your cases.' : 'They can now manage the hospital.', data: { hospitalId: invite.hospitalId } });
    return { ok: true as const, hospitalId: invite.hospitalId, hospitalName: invite.hospital.name };
  },
});
