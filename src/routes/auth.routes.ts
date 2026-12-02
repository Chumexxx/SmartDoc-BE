import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { authLimiter, otpLimiter } from '../middleware/rate-limit.middleware.js';
import { authController as c } from '../controllers/auth.controller.js';
import {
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

export const authRouter = Router();
const M = '/auth';
const tags = ['Auth'];
authRouter.use(authLimiter);

// Sign-up and email verification. (Doctors don't sign up: hospitals invite them.)
defineRoute(authRouter, M, {
  ...registerPatient,
  method: 'post',
  path: '/register/patient',
  status: 201,
  tags,
  public: true,
  summary: 'Create a patient account',
  handler: c.registerPatient,
});

defineRoute(authRouter, M, {
  ...registerHospital,
  method: 'post',
  path: '/register/hospital',
  status: 201,
  tags,
  public: true,
  summary: 'Register a hospital and its first administrator (hospital starts unverified)',
  handler: c.registerHospital,
});

defineRoute(authRouter, M, {
  ...verifyEmail,
  method: 'post',
  path: '/verify-email',
  tags,
  public: true,
  middleware: [otpLimiter],
  summary: 'Verify an email address with the 6-digit code',
  handler: c.verifyEmail,
});

defineRoute(authRouter, M, {
  ...resendVerification,
  method: 'post',
  path: '/verify-email/resend',
  tags,
  public: true,
  middleware: [otpLimiter],
  summary: 'Send a new verification code (always succeeds, to avoid revealing accounts)',
  handler: c.resendVerification,
});

// Sign-in.
defineRoute(authRouter, M, {
  ...login,
  method: 'post',
  path: '/login',
  tags,
  public: true,
  summary: 'Sign in with email and password',
  handler: c.login,
});

defineRoute(authRouter, M, {
  ...loginMfa,
  method: 'post',
  path: '/login/mfa',
  tags,
  public: true,
  middleware: [otpLimiter],
  summary: 'Complete sign-in with an authenticator code or a one-time recovery code',
  handler: c.loginMfa,
});

// Patients can also sign in without a password: phone + code, a one-time link from WhatsApp, Google or Apple.
defineRoute(authRouter, M, {
  ...signInOptions,
  method: 'get',
  path: '/options',
  tags,
  public: true,
  summary: 'Which sign-in methods are switched on (for the sign-in screens), and the WhatsApp number to message',
  handler: c.signInOptions,
});

defineRoute(authRouter, M, {
  ...phoneStart,
  method: 'post',
  path: '/phone/start',
  tags,
  public: true,
  middleware: [otpLimiter],
  summary: 'Patients: send a sign-in code to your phone (on WhatsApp if you use SmartDoc there, otherwise SMS). Always answers the same way.',
  handler: c.phoneStart,
});

defineRoute(authRouter, M, {
  ...phoneVerify,
  method: 'post',
  path: '/phone/verify',
  tags,
  public: true,
  middleware: [otpLimiter],
  summary: 'Patients: sign in with the code sent to your phone',
  handler: c.phoneVerify,
});

defineRoute(authRouter, M, {
  ...magicLink,
  method: 'post',
  path: '/magic-link',
  tags,
  public: true,
  middleware: [otpLimiter],
  summary: 'Sign in with a one-time link sent on WhatsApp (15 minutes, single use)',
  handler: c.magicLink,
});

defineRoute(authRouter, M, {
  ...socialSignIn,
  method: 'post',
  path: '/oauth/:provider',
  tags,
  public: true,
  summary: 'Patients: sign in or sign up with a Google or Apple ID token. New accounts need acceptTerms (400 TERMS_REQUIRED otherwise).',
  handler: c.social,
});

defineRoute(authRouter, M, {
  ...linkSocial,
  method: 'post',
  path: '/link/:provider',
  tags,
  summary: 'Connect Google or Apple to your account (and use its email if you have none yet)',
  handler: c.linkSocial,
});

// Two-step verification settings.
defineRoute(authRouter, M, {
  ...mfaStatus,
  method: 'get',
  path: '/mfa',
  tags,
  allowWithoutMfa: true,
  summary: 'Your two-step verification status',
  handler: c.mfaStatus,
});

defineRoute(authRouter, M, {
  ...mfaSetup,
  method: 'post',
  path: '/mfa/setup',
  tags,
  allowWithoutMfa: true,
  summary: 'Start authenticator-app setup; returns the secret to show as a QR code',
  handler: c.mfaSetup,
});

defineRoute(authRouter, M, {
  ...mfaEnable,
  method: 'post',
  path: '/mfa/enable',
  tags,
  allowWithoutMfa: true,
  summary: 'Confirm authenticator setup with a code; returns a verified session and 10 one-time recovery codes (shown once)',
  handler: c.mfaEnable,
});

defineRoute(authRouter, M, {
  ...mfaRecoveryCodes,
  method: 'post',
  path: '/mfa/recovery-codes',
  tags,
  summary: 'Create a new set of recovery codes (the old ones stop working). Needs your password and a code.',
  handler: c.mfaRecoveryCodes,
});

defineRoute(authRouter, M, {
  ...mfaChangeStart,
  method: 'post',
  path: '/mfa/change/start',
  tags,
  summary: 'Move two-step verification to a new authenticator: confirm with your password and a current (or recovery) code, then scan the new QR code',
  handler: c.mfaChangeStart,
});

defineRoute(authRouter, M, {
  ...mfaChangeConfirm,
  method: 'post',
  path: '/mfa/change/confirm',
  tags,
  summary: 'Finish moving to the new authenticator with a code from it; the old authenticator stops working',
  handler: c.mfaChangeConfirm,
});

defineRoute(authRouter, M, {
  ...mfaDisable,
  method: 'post',
  path: '/mfa/disable',
  tags,
  summary: 'Turn off two-step verification (needs your password and a code). Not allowed where your role requires it.',
  handler: c.mfaDisable,
});

// Sessions.
defineRoute(authRouter, M, {
  ...refresh,
  method: 'post',
  path: '/refresh',
  tags,
  public: true,
  summary: 'Exchange a refresh token for a new access token (rotates the refresh token)',
  handler: c.refresh,
});

defineRoute(authRouter, M, {
  ...logout,
  method: 'post',
  path: '/logout',
  tags,
  allowWithoutMfa: true,
  summary: 'Sign out this device',
  handler: c.logout,
});

defineRoute(authRouter, M, {
  ...logout,
  method: 'post',
  path: '/logout-all',
  tags,
  allowWithoutMfa: true,
  summary: 'Sign out every device',
  handler: c.logoutAll,
});

// Passwords.
defineRoute(authRouter, M, {
  ...forgotPassword,
  method: 'post',
  path: '/password/forgot',
  tags,
  public: true,
  middleware: [otpLimiter],
  summary: 'Email a password-reset code (always succeeds)',
  handler: c.forgotPassword,
});

defineRoute(authRouter, M, {
  ...resetPassword,
  method: 'post',
  path: '/password/reset',
  tags,
  public: true,
  middleware: [otpLimiter],
  summary: 'Set a new password using the emailed code; signs out every device',
  handler: c.resetPassword,
});

defineRoute(authRouter, M, {
  ...changePassword,
  method: 'post',
  path: '/password/change',
  tags,
  summary: 'Change password while signed in; signs out other devices',
  handler: c.changePassword,
});

// Hospital invitations (how doctors and co-administrators get onto SmartDoc).
defineRoute(authRouter, M, {
  ...inviteInfo,
  method: 'get',
  path: '/invites/:token',
  tags,
  public: true,
  summary: 'Look up an invitation before accepting it',
  handler: c.inviteInfo,
});

defineRoute(authRouter, M, {
  ...acceptInvite,
  method: 'post',
  path: '/invites/:token/accept',
  tags,
  public: true,
  summary: 'Accept a hospital invitation and create the account',
  handler: c.acceptInvite,
});

defineRoute(authRouter, M, {
  ...joinInvite,
  method: 'post',
  path: '/invites/:token/join',
  tags,
  allowWithoutMfa: true,
  summary: 'Join a hospital with the account you are signed in to (e.g. a doctor moving to, or adding, another hospital)',
  handler: c.joinInvite,
});
