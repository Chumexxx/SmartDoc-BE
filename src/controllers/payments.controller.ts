import type { Request, Response } from 'express';
import type { CtxOf, ResOf } from '../routes/define-route.js';
import { paystack } from '../integrations/paystack.js';
import { audit } from '../services/audit.service.js';
import { paymentsService } from '../services/payments.service.js';
import type { checkPayment, startPayment } from '../dtos/payments.dto.js';

export const paymentsController = {
  async start({ auth, params, body, req }: CtxOf<typeof startPayment>): Promise<ResOf<typeof startPayment>> {
    const r = await paymentsService.start(auth.userId, params.id, body.callbackUrl);
    await audit(req, { action: 'payment.initialize', resourceType: 'payment', resourceId: r.reference, patientId: auth.userId });
    return r;
  },

  async check({ auth, params }: CtxOf<typeof checkPayment>): Promise<ResOf<typeof checkPayment>> {
    const p = await paymentsService.check(auth.userId, params.reference);
    return { reference: p.reference, status: p.status, amountKobo: p.amountKobo, authorizationUrl: null };
  },

  async devComplete(req: Request, res: Response) {
    await paymentsService.devComplete(String(req.params.reference));
    res.type('html').send('<p style="font-family:sans-serif">Test payment complete. You can close this tab and return to SmartDoc.</p>');
  },

  /** Paystack webhook (raw body). Answer 200 quickly once verified so Paystack doesn't retry. */
  async webhook(req: Request, res: Response) {
    if (!paystack.validSignature(req.headers['x-paystack-signature'], req.body)) {
      res.status(401).end();
      return;
    }
    await paymentsService.handleWebhook(req.body as Buffer);
    res.status(200).end();
  },
};
