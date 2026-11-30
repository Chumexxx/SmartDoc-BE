import { randomInt } from 'node:crypto';
import { authenticator } from 'otplib';
import type { User } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { decrypt, encrypt, hmacSha256 } from '../../core/security/crypto.js';
import { env } from '../../config/env.js';

/**
 * Two-step verification with an authenticator app (TOTP, RFC 6238: 6 digits, 30-second steps), plus one-time
 * recovery codes.
 *
 *  - Codes are single-use: the last accepted time step is stored and only a LATER step is accepted, with an atomic
 *    conditional update so two requests racing with the same code can't both succeed.
 *  - One step of clock drift either side is tolerated.
 *  - Secrets are encrypted at rest; recovery codes are stored as keyed hashes and shown to the user exactly once.
 */
authenticator.options = { window: 1, step: 30 };
const STEP_SECONDS = 30;

export const RECOVERY_CODE_COUNT = 10;
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const recoveryKey = () => hmacSha256(env.DATA_ENCRYPTION_KEY, 'smartdoc-mfa-recovery-v1');

export function newMfaSecret(email: string) {
  const secret = authenticator.generateSecret(20);
  return { secretEnc: encrypt(secret), secret, otpauthUrl: authenticator.keyuri(email, 'SmartDoc', secret) };
}

const clean = (code: string) => code.replace(/\s/g, '');

/** The time step a code belongs to, or null if it doesn't match the secret within the drift window. */
function matchingStep(secretEnc: string, code: string): number | null {
  const delta = authenticator.checkDelta(clean(code), decrypt(secretEnc));
  if (delta === null) return null;
  return Math.floor(Date.now() / 1000 / STEP_SECONDS) + delta;
}

/**
 * Accepts the code once. `secretEnc` defaults to the user's enrolled secret (pass the pending secret when confirming
 * a new authenticator).
 */
export async function verifyTotpOnce(user: Pick<User, 'id' | 'mfaSecretEnc'>, code: string, secretEnc = user.mfaSecretEnc): Promise<boolean> {
  if (!secretEnc || !/^\d{6}$/.test(clean(code))) return false;
  const step = matchingStep(secretEnc, code);
  if (step === null) return false;
  const claimed = await prisma.user.updateMany({
    where: { id: user.id, OR: [{ mfaLastStep: null }, { mfaLastStep: { lt: BigInt(step) } }] },
    data: { mfaLastStep: BigInt(step) },
  });
  return claimed.count === 1;
}

// ─── Recovery codes ────────────────────────────────────────────────────────

const normaliseRecovery = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');
const hashRecovery = (code: string) => hmacSha256(recoveryKey(), normaliseRecovery(code));

function newRecoveryCode() {
  const chars = Array.from({ length: 10 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join('');
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

/** Replace every recovery code with a fresh set; returns the plain codes to show once. */
export async function issueRecoveryCodes(userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
  await prisma.$transaction([
    prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
    prisma.mfaRecoveryCode.createMany({ data: codes.map((c) => ({ userId, codeHash: hashRecovery(c) })) }),
  ]);
  return codes;
}

export async function consumeRecoveryCode(userId: string, code: string): Promise<boolean> {
  if (normaliseRecovery(code).length !== 10) return false;
  const used = await prisma.mfaRecoveryCode.updateMany({ where: { userId, codeHash: hashRecovery(code), usedAt: null }, data: { usedAt: new Date() } });
  return used.count === 1;
}

export const recoveryCodesLeft = (userId: string) => prisma.mfaRecoveryCode.count({ where: { userId, usedAt: null } });

export async function clearMfa(userId: string) {
  await prisma.$transaction([
    prisma.user.update({ where: { id: userId }, data: { mfaSecretEnc: null, mfaEnabledAt: null, mfaPendingSecretEnc: null, mfaLastStep: null, mfaFailedCount: 0 } }),
    prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
  ]);
}

/** A second factor: a current authenticator code, or an unused recovery code. */
export interface SecondFactor { code?: string; recoveryCode?: string }
export async function verifySecondFactor(user: Pick<User, 'id' | 'mfaSecretEnc'>, f: SecondFactor): Promise<'totp' | 'recovery' | null> {
  if (f.code && (await verifyTotpOnce(user, f.code))) return 'totp';
  if (f.recoveryCode && (await consumeRecoveryCode(user.id, f.recoveryCode))) return 'recovery';
  return null;
}

/** Exposed for tests and the local demo helper. */
export const currentTotp = (secret: string) => authenticator.generate(secret);
