import { authenticator } from 'otplib';
import { decrypt, encrypt } from '../lib/crypto.js';

authenticator.options = { window: 1, step: 30 };

export function newMfaSecret(email: string) {
  const secret = authenticator.generateSecret(20);
  return {
    secretEnc: encrypt(secret),
    secret,
    otpauthUrl: authenticator.keyuri(email, 'SmartDoc', secret),
  };
}

export function verifyMfaCode(secretEnc: string, code: string) {
  return authenticator.check(code.replace(/\s/g, ''), decrypt(secretEnc));
}

/** Exposed for tests. */
export const currentTotp = (secret: string) => authenticator.generate(secret);
