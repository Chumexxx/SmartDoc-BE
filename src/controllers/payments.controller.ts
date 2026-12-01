import type { Request, Response } from 'express';
import type { CtxOf } from '../models/handler-context.model.js';
import { paymentsService as svc } from '../services/payments.service.js';
import type { checkPayment, startPayment } from '../dtos/payments.dto.js';

export const paymentsController = {
  start: ({ auth, meta, params, body }: CtxOf<typeof startPayment>) => svc.start(meta, auth.userId, params.id, body.callbackUrl),
  check: ({ auth, params }: CtxOf<typeof checkPayment>) => svc.checkStatus(auth.userId, params.reference),

  /** Development only: the local stand-in for Paystack's hosted page. */
  async devComplete(req: Request, res: Response) {
    await svc.devComplete(String(req.params.reference));
    res.type('html').send('<p style="font-family:sans-serif">Test payment complete. You can close this tab and return to SmartDoc.</p>');
  },

  /** Paystack webhook (raw body). Answer quickly so Paystack doesn't retry. */
  async webhook(req: Request, res: Response) {
    const accepted = await svc.receiveWebhook(req.headers['x-paystack-signature'], req.body as Buffer);
    res.status(accepted ? 200 : 401).end();
  },
};
