import { whatsappController as c } from '../controllers/whatsapp.controller.js';

/** Mounted in app.ts (raw body, before JSON parsing): GET for Meta's one-time check, POST for messages. */
export const whatsappWebhookVerify = c.verify;
export const whatsappWebhookReceive = c.receive;
