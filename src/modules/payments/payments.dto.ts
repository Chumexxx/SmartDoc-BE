import { z } from 'zod';
import { idParam } from '../../core/http/define-route.js';

export const paymentDto = z.object({
  reference: z.string(),
  status: z.enum(['PENDING', 'SUCCESS', 'FAILED', 'WAIVED']),
  amountKobo: z.number(),
  /** Open this URL (browser / in-app browser) to pay. Absent once paid. */
  authorizationUrl: z.string().nullable(),
});

// ─── Contracts ─────────────────────────────────────────────────────────────

export const startPayment = { params: idParam, body: z.object({ callbackUrl: z.url().optional() }).strict(), response: paymentDto };
export const checkPayment = { params: z.object({ reference: z.string().min(5).max(100) }), response: paymentDto };
