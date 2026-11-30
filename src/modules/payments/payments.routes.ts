import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../core/database/prisma.js';
import { env } from '../../config/env.js';
import { defineRoute, idParam } from '../../core/http/define-route.js';
import { AppError, badRequest, forbidden, notFound } from '../../core/errors/app-error.js';
import { hmacSha512Hex, randomToken, safeEqual } from '../../core/security/crypto.js';
import { logger } from '../../core/logging/logger.js';
import { audit } from '../audit/audit.service.js';
import { systemMessage } from '../encounters/message.service.js';
import { emitToEncounter } from '../../realtime/socket.js';
import { notify } from '../notifications/notification.service.js';

export const paymentsRouter = Router();
const M = '/payments';
const PAYSTACK = 'https://api.paystack.co';

const paymentDto = z.object({
  reference: z.string(),
  status: z.enum(['PENDING', 'SUCCESS', 'FAILED', 'WAIVED']),
  amountKobo: z.number(),
  /** Open this URL (browser / in-app browser) to pay. Absent once paid. */
  authorizationUrl: z.string().nullable(),
});

async function paystack<T>(path: string, init?: RequestInit): Promise<T> {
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

/** Marks a payment paid (idempotent) and opens the doctor consultation. */
async function settle(reference: string, paidAmountKobo: number) {
  const payment = await prisma.payment.findUnique({ where: { reference } });
  if (!payment || payment.status === 'SUCCESS') return payment;
  if (paidAmountKobo < payment.amountKobo) {
    logger.warn({ reference }, 'Underpayment ignored');
    return payment;
  }
  const updated = await prisma.payment.update({ where: { id: payment.id }, data: { status: 'SUCCESS', paidAt: new Date() } });
  if (payment.encounterId) {
    const e = await prisma.encounter.findUnique({ where: { id: payment.encounterId } });
    if (e?.status === 'AWAITING_PAYMENT') {
      await prisma.encounter.update({ where: { id: e.id }, data: { status: 'WITH_DOCTOR' } });
      await systemMessage(e.id, 'Payment received. Your doctor can now chat and call you here.');
      emitToEncounter(e.id, 'encounter:updated', { id: e.id, status: 'WITH_DOCTOR' });
      if (e.doctorId) await notify([e.doctorId], { type: 'payment.received', title: 'Patient has paid', body: 'Your consultation is open.', data: { encounterId: e.id } }, { urgent: true });
    }
  }
  return updated;
}

defineRoute(paymentsRouter, M, {
  method: 'post',
  path: '/encounters/:id',
  summary: 'Start paying the consultation fee for a case a doctor has accepted',
  tags: ['Payments'],
  permissions: ['payments:create'],
  params: idParam,
  body: z.object({ callbackUrl: z.url().optional() }).strict(),
  response: paymentDto,
  handler: async ({ auth, params, body, req }) => {
    const e = await prisma.encounter.findUnique({ where: { id: params.id }, include: { hospital: true, patient: true } });
    if (!e || e.patientId !== auth.userId) throw notFound('Consultation');
    if (e.status !== 'AWAITING_PAYMENT') throw badRequest('No payment is due for this consultation');
    const amountKobo = e.hospital?.consultationFeeKobo ?? env.DEFAULT_CONSULTATION_FEE_KOBO;

    const pending = await prisma.payment.findFirst({ where: { encounterId: e.id, status: 'PENDING', amountKobo }, orderBy: { createdAt: 'desc' } });
    const reference = pending?.reference ?? `sd_${randomToken(12)}`;
    if (!pending) await prisma.payment.create({ data: { userId: auth.userId, encounterId: e.id, amountKobo, reference } });

    let authorizationUrl: string;
    if (!env.PAYSTACK_SECRET_KEY) {
      if (env.isProd) throw new AppError(503, 'PAYMENTS_UNAVAILABLE', 'Payments are not configured');
      // Development without keys: a local URL that completes the payment (see /payments/dev/complete).
      authorizationUrl = `${env.API_PUBLIC_URL}/api/v1/payments/dev/complete/${reference}`;
    } else {
      const callback = body.callbackUrl && env.CORS_ORIGINS.some((o) => body.callbackUrl!.startsWith(o)) ? body.callbackUrl : `${env.WEB_APP_URL}/payments/return`;
      const data = await paystack<{ authorization_url: string }>('/transaction/initialize', {
        method: 'POST',
        body: JSON.stringify({ email: e.patient.email, amount: amountKobo, currency: 'NGN', reference, callback_url: callback, metadata: { encounterId: e.id } }),
      });
      authorizationUrl = data.authorization_url;
    }
    await audit(req, { action: 'payment.initialize', resourceType: 'payment', resourceId: reference, patientId: auth.userId });
    return { reference, status: 'PENDING' as const, amountKobo, authorizationUrl };
  },
});

defineRoute(paymentsRouter, M, {
  method: 'get',
  path: '/:reference',
  summary: 'Check a payment (verifies with Paystack if still pending)',
  tags: ['Payments'],
  params: z.object({ reference: z.string().min(5).max(100) }),
  response: paymentDto,
  handler: async ({ auth, params }) => {
    let payment = await prisma.payment.findUnique({ where: { reference: params.reference } });
    if (!payment || payment.userId !== auth.userId) throw notFound('Payment');
    if (payment.status === 'PENDING' && env.PAYSTACK_SECRET_KEY) {
      const data = await paystack<{ status: string; amount: number }>(`/transaction/verify/${encodeURIComponent(payment.reference)}`);
      if (data.status === 'success') payment = (await settle(payment.reference, data.amount)) ?? payment;
      else if (data.status === 'failed' || data.status === 'abandoned') {
        payment = await prisma.payment.update({ where: { id: payment.id }, data: { status: 'FAILED' } });
      }
    }
    return { reference: payment.reference, status: payment.status, amountKobo: payment.amountKobo, authorizationUrl: null };
  },
});

if (!env.isProd) {
  // Development only: simulates Paystack completing the payment when no keys are configured.
  paymentsRouter.get('/dev/complete/:reference', async (req: Request, res: Response) => {
    if (env.PAYSTACK_SECRET_KEY) throw forbidden();
    const p = await prisma.payment.findUnique({ where: { reference: String(req.params.reference) } });
    if (!p) throw notFound('Payment');
    await settle(p.reference, p.amountKobo);
    res.type('html').send('<p style="font-family:sans-serif">Test payment complete. You can close this tab and return to SmartDoc.</p>');
  });
}

/**
 * Paystack webhook. Mounted with a raw body parser in app.ts; the signature is an HMAC-SHA512 of the
 * exact raw body. Always answer 200 quickly once verified so Paystack doesn't retry.
 */
export async function paystackWebhook(req: Request, res: Response) {
  const signature = req.headers['x-paystack-signature'];
  const raw = req.body as Buffer;
  if (!env.PAYSTACK_SECRET_KEY || typeof signature !== 'string' || !Buffer.isBuffer(raw) || !safeEqual(signature, hmacSha512Hex(env.PAYSTACK_SECRET_KEY, raw))) {
    res.status(401).end();
    return;
  }
  try {
    const event = JSON.parse(raw.toString('utf8')) as { event: string; data?: { reference?: string; amount?: number; status?: string } };
    if (event.event === 'charge.success' && event.data?.reference && typeof event.data.amount === 'number') {
      await settle(event.data.reference, event.data.amount);
    }
  } catch (err) {
    logger.error({ err }, 'Paystack webhook processing failed');
  }
  res.status(200).end();
}
