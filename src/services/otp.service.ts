import type { OtpPurpose } from '@prisma/client';
import { credentialsRepository as repo } from '../repositories/credentials.repository.js';
import { numericCode, safeEqual, sha256 } from '../security/crypto.js';
import { badRequest, tooMany } from '../errors/app-error.js';

const TTL_MINUTES: Record<OtpPurpose, number> = { EMAIL_VERIFY: 30, PASSWORD_RESET: 15, PHONE_LOGIN: 10, MAGIC_LINK: 15, PHONE_VERIFY: 10 };
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 60_000;

/** Creates a fresh 6-digit code (invalidating earlier ones) and returns it for delivery. */
export async function createOtp(userId: string, purpose: OtpPurpose): Promise<string> {
  const recent = await repo.recentOtp(userId, purpose, new Date(Date.now() - RESEND_COOLDOWN_MS));
  if (recent) throw tooMany('Please wait a minute before requesting another code.');

  await repo.burnOtps(userId, purpose);
  const code = numericCode(6);
  await repo.createOtp({ userId, purpose, codeHash: sha256(`${userId}:${purpose}:${code}`), expiresAt: new Date(Date.now() + TTL_MINUTES[purpose] * 60_000) });
  return code;
}

/** Throws unless `code` matches the live code. Five wrong guesses burns the code. */
export async function consumeOtp(userId: string, purpose: OtpPurpose, code: string) {
  const otp = await repo.liveOtp(userId, purpose);
  if (!otp) throw badRequest('This code has expired. Request a new one.');
  if (otp.attempts >= MAX_ATTEMPTS) throw tooMany('Too many wrong codes. Request a new one.');

  if (!safeEqual(otp.codeHash, sha256(`${userId}:${purpose}:${code}`))) {
    const attempts = otp.attempts + 1;
    await repo.recordOtpAttempt(otp.id, attempts, attempts >= MAX_ATTEMPTS);
    throw badRequest('That code is incorrect.');
  }
  await repo.useOtp(otp.id);
}
