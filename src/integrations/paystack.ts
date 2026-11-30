import { env } from '../config/env.js';
import { AppError } from '../core/errors/app-error.js';
import { hmacSha512Hex, safeEqual } from '../core/security/crypto.js';
import { logger } from '../core/logging/logger.js';

/** Paystack (payments) API client. Without a secret key the app uses a development-only completion link instead. */
const PAYSTACK = 'https://api.paystack.co';

export const paystackConfigured = () => !!env.PAYSTACK_SECRET_KEY;

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${PAYSTACK}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json', ...init?.headers },
  });
  const json = (await res.json().catch(() => ({}))) as { status?: boolean; message?: string; data?: T };
  if (!res.ok || !json.status || !json.data) {
    logger.warn({ status: res.status, message: json.message }, 'Paystack request failed');
    throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'Payment provider is unavailable. Try again shortly.');
  }
  return json.data;
}

export const paystack = {
  initialize: (input: { email: string; amountKobo: number; reference: string; callbackUrl: string; metadata: Record<string, string> }) =>
    call<{ authorization_url: string }>('/transaction/initialize', {
      method: 'POST',
      body: JSON.stringify({ email: input.email, amount: input.amountKobo, currency: 'NGN', reference: input.reference, callback_url: input.callbackUrl, metadata: input.metadata }),
    }),

  verify: (reference: string) => call<{ status: string; amount: number }>(`/transaction/verify/${encodeURIComponent(reference)}`),

  /** Webhook signature: HMAC-SHA512 of the exact raw body with the secret key. */
  validSignature: (signature: unknown, raw: unknown): raw is Buffer =>
    !!env.PAYSTACK_SECRET_KEY && typeof signature === 'string' && Buffer.isBuffer(raw) && safeEqual(signature, hmacSha512Hex(env.PAYSTACK_SECRET_KEY, raw)),
};
