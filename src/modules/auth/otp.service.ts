import type { OtpPurpose } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { numericCode, safeEqual, sha256 } from '../../core/security/crypto.js';
import { badRequest, tooMany } from '../../core/errors/app-error.js';

const TTL_MINUTES: Record<OtpPurpose, number> = { EMAIL_VERIFY: 30, PASSWORD_RESET: 15, PHONE_VERIFY: 10 };
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 60_000;

/** Creates a fresh 6-digit code (invalidating earlier ones) and returns it for delivery. */
export async function createOtp(userId: string, purpose: OtpPurpose): Promise<string> {
  const recent = await prisma.otpCode.findFirst({
    where: { userId, purpose, createdAt: { gt: new Date(Date.now() - RESEND_COOLDOWN_MS) } },
  });
  if (recent) throw tooMany('Please wait a minute before requesting another code.');

  await prisma.otpCode.updateMany({ where: { userId, purpose, usedAt: null }, data: { usedAt: new Date() } });
  const code = numericCode(6);
  await prisma.otpCode.create({
    data: {
      userId,
      purpose,
      codeHash: sha256(`${userId}:${purpose}:${code}`),
      expiresAt: new Date(Date.now() + TTL_MINUTES[purpose] * 60_000),
    },
  });
  return code;
}

/** Throws unless `code` matches the live code. Five wrong guesses burns the code. */
export async function consumeOtp(userId: string, purpose: OtpPurpose, code: string) {
  const otp = await prisma.otpCode.findFirst({
    where: { userId, purpose, usedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
  });
  if (!otp) throw badRequest('This code has expired. Request a new one.');
  if (otp.attempts >= MAX_ATTEMPTS) throw tooMany('Too many wrong codes. Request a new one.');

  if (!safeEqual(otp.codeHash, sha256(`${userId}:${purpose}:${code}`))) {
    const attempts = otp.attempts + 1;
    await prisma.otpCode.update({
      where: { id: otp.id },
      data: { attempts, ...(attempts >= MAX_ATTEMPTS ? { usedAt: new Date() } : {}) },
    });
    throw badRequest('That code is incorrect.');
  }
  await prisma.otpCode.update({ where: { id: otp.id }, data: { usedAt: new Date() } });
}
