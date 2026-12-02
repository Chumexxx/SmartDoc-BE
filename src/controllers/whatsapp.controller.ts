import type { Request, Response } from 'express';
import { whatsappService as svc } from '../services/whatsapp.service.js';

/** WhatsApp Cloud API webhook (mounted in app.ts with a raw body: Meta signs the exact bytes). */
export const whatsappController = {
  verify(req: Request, res: Response) {
    const q = req.query as Record<string, string | undefined>;
    res.type('text/plain').send(svc.verifySubscription(q['hub.mode'], q['hub.verify_token'], q['hub.challenge']));
  },
  receive(req: Request, res: Response) {
    const accepted = svc.receive(req.body as Buffer, req.headers['x-hub-signature-256'] as string | undefined);
    res.status(accepted ? 200 : 401).end();
  },
};
