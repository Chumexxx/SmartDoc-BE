import type { OtpPurpose } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';

/** Data access for credentials: refresh-token sessions, one-time email codes, and two-step verification state. */
export const credentialsRepository = {
  // Sessions (rotating refresh tokens, grouped into families per login)
  createSession: (data: { userId: string; tokenHash: string; familyId: string; mfaVerified: boolean; userAgent?: string; ip?: string; expiresAt: Date }) => prisma.refreshToken.create({ data }),
  sessionByHash: (tokenHash: string) => prisma.refreshToken.findUnique({ where: { tokenHash }, include: { user: { select: { id: true, role: true, status: true } } } }),
  idByHash: async (tokenHash: string) => (await prisma.refreshToken.findUniqueOrThrow({ where: { tokenHash }, select: { id: true } })).id,
  markRotated: (id: string, replacedBy: string) => prisma.refreshToken.update({ where: { id }, data: { revokedAt: new Date(), replacedBy } }),
  revokeFamily: (familyId: string) => prisma.refreshToken.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: new Date() } }),
  revokeAllForUser: (userId: string) => prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } }),

  // One-time codes (email verification, password reset)
  recentOtp: (userId: string, purpose: OtpPurpose, since: Date) => prisma.otpCode.findFirst({ where: { userId, purpose, createdAt: { gt: since } } }),
  burnOtps: (userId: string, purpose: OtpPurpose) => prisma.otpCode.updateMany({ where: { userId, purpose, usedAt: null }, data: { usedAt: new Date() } }),
  createOtp: (data: { userId: string; purpose: OtpPurpose; codeHash: string; expiresAt: Date }) => prisma.otpCode.create({ data }),
  liveOtp: (userId: string, purpose: OtpPurpose) => prisma.otpCode.findFirst({ where: { userId, purpose, usedAt: null, expiresAt: { gt: new Date() } }, orderBy: { createdAt: 'desc' } }),
  recordOtpAttempt: (id: string, attempts: number, burn: boolean) => prisma.otpCode.update({ where: { id }, data: { attempts, ...(burn ? { usedAt: new Date() } : {}) } }),
  useOtp: (id: string) => prisma.otpCode.update({ where: { id }, data: { usedAt: new Date() } }),

  // Two-step verification
  /** Accept a TOTP step only if it's later than the last accepted one (atomic, so a code can't be used twice). */
  claimTotpStep: async (userId: string, step: bigint) =>
    (await prisma.user.updateMany({ where: { id: userId, OR: [{ mfaLastStep: null }, { mfaLastStep: { lt: step } }] }, data: { mfaLastStep: step } })).count === 1,
  replaceRecoveryCodes: (userId: string, codeHashes: string[]) =>
    prisma.$transaction([prisma.mfaRecoveryCode.deleteMany({ where: { userId } }), prisma.mfaRecoveryCode.createMany({ data: codeHashes.map((codeHash) => ({ userId, codeHash })) })]),
  useRecoveryCode: async (userId: string, codeHash: string) =>
    (await prisma.mfaRecoveryCode.updateMany({ where: { userId, codeHash, usedAt: null }, data: { usedAt: new Date() } })).count === 1,
  recoveryCodesLeft: (userId: string) => prisma.mfaRecoveryCode.count({ where: { userId, usedAt: null } }),
  clearMfa: (userId: string) =>
    prisma.$transaction([
      prisma.user.update({ where: { id: userId }, data: { mfaSecretEnc: null, mfaEnabledAt: null, mfaPendingSecretEnc: null, mfaLastStep: null, mfaFailedCount: 0 } }),
      prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
    ]),
};
