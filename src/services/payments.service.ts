import { env } from '../config/env.js';
import { AppError, badRequest, forbidden, notFound } from '../errors/app-error.js';
import { randomToken } from '../security/crypto.js';
import { logger } from '../utils/logger.js';
import { paystack, paystackConfigured } from '../integrations/paystack.js';
import { emitToEncounter } from '../realtime/socket.js';
import { systemMessage } from './messages.service.js';
import { notify } from './notifications.service.js';
import { paymentsRepository as repo } from '../repositories/payments.repository.js';
import type { RequestMeta } from '../models/request.model.js';
import { audit } from './audit.service.js';
/**
 * Paystack requires an email on every payment. Patients who joined on WhatsApp may not have one: use an address on
 * SmartDoc's own domain that identifies the account (receipts are also shown in the app and sent on WhatsApp).
 */
const paystackEmail = (p: { id: string; email: string | null }) => p.email ?? `patient-${p.id}@payments.smartdoc.ng`;

/**
 * Consultation fees. A patient pays after a doctor accepts a non-emergency case; settling a payment (from the webhook,
 * a status check, or the dev link) is idempotent and opens the consultation.
 */
export const paymentsService = {
  async start(meta: RequestMeta, patientId: string, encounterId: string, callbackUrl?: string) {
    const e = await repo.findEncounterForPayment(encounterId);
    if (!e || e.patientId !== patientId) throw notFound('Consultation');
    if (e.status !== 'AWAITING_PAYMENT') throw badRequest('No payment is due for this consultation');
    const amountKobo = e.hospital?.consultationFeeKobo ?? env.DEFAULT_CONSULTATION_FEE_KOBO;

    const pending = await repo.findPendingFor(e.id, amountKobo);
    const reference = pending?.reference ?? `sd_${randomToken(12)}`;
    if (!pending) await repo.create({ userId: patientId, encounterId: e.id, amountKobo, reference });

    let authorizationUrl: string;
    if (!paystackConfigured()) {
      if (env.isProd) throw new AppError(503, 'PAYMENTS_UNAVAILABLE', 'Payments are not configured');
      // Development without keys: a local URL that completes the payment.
      authorizationUrl = `${env.API_PUBLIC_URL}/api/v1/payments/dev/complete/${reference}`;
    } else {
      const callback = callbackUrl && env.CORS_ORIGINS.some((o) => callbackUrl.startsWith(o)) ? callbackUrl : `${env.WEB_APP_URL}/payments/return`;
      authorizationUrl = (await paystack.initialize({ email: paystackEmail(e.patient), amountKobo, reference, callbackUrl: callback, metadata: { encounterId: e.id } })).authorization_url;
    }
    await audit(meta, { action: 'payment.initialize', resourceType: 'payment', resourceId: reference, patientId });
    return { reference, status: 'PENDING' as const, amountKobo, authorizationUrl };
  },

  async check(userId: string, reference: string) {
    let payment = await repo.findByReference(reference);
    if (!payment || payment.userId !== userId) throw notFound('Payment');
    if (payment.status === 'PENDING' && paystackConfigured()) {
      const data = await paystack.verify(payment.reference);
      if (data.status === 'success') payment = (await paymentsService.settle(payment.reference, data.amount)) ?? payment;
      else if (data.status === 'failed' || data.status === 'abandoned') payment = await repo.markFailed(payment.id);
    }
    return payment;
  },

  /** Mark a payment paid (idempotent) and open the doctor consultation. */
  async settle(reference: string, paidAmountKobo: number) {
    const payment = await repo.findByReference(reference);
    if (!payment || payment.status === 'SUCCESS') return payment;
    if (paidAmountKobo < payment.amountKobo) {
      logger.warn({ reference }, 'Underpayment ignored');
      return payment;
    }
    const updated = await repo.markPaid(payment.id);
    if (payment.encounterId) {
      const e = await repo.findEncounter(payment.encounterId);
      if (e?.status === 'AWAITING_PAYMENT') {
        await repo.openConsultation(e.id);
        await systemMessage(e.id, 'Payment received. Your doctor can now chat and call you here.');
        emitToEncounter(e.id, 'encounter:updated', { id: e.id, status: 'WITH_DOCTOR' });
        if (e.doctorId) await notify([e.doctorId], { type: 'payment.received', title: 'Patient has paid', body: 'Your consultation is open.', data: { encounterId: e.id } }, { urgent: true });
      }
    }
    return updated;
  },

  /** Development only: simulate Paystack completing a payment when no keys are configured. */
  /** The patient's view of one payment. */
  async checkStatus(userId: string, reference: string) {
    const p = await this.check(userId, reference);
    return { reference: p.reference, status: p.status, amountKobo: p.amountKobo, authorizationUrl: null };
  },

  /** Paystack webhook: verify the signature over the raw body, then settle. Returns false for a forged call. */
  async receiveWebhook(signature: string | string[] | undefined, rawBody: Buffer) {
    if (!paystack.validSignature(signature, rawBody)) return false;
    await this.handleWebhook(rawBody);
    return true;
  },

  async devComplete(reference: string) {
    if (paystackConfigured()) throw forbidden();
    const p = await repo.findByReference(reference);
    if (!p) throw notFound('Payment');
    await paymentsService.settle(p.reference, p.amountKobo);
  },

  async handleWebhook(rawBody: Buffer) {
    try {
      const event = JSON.parse(rawBody.toString('utf8')) as { event: string; data?: { reference?: string; amount?: number } };
      if (event.event === 'charge.success' && event.data?.reference && typeof event.data.amount === 'number') {
        await paymentsService.settle(event.data.reference, event.data.amount);
      }
    } catch (err) {
      logger.error({ err }, 'Paystack webhook processing failed');
    }
  },
};
