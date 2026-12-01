import { Router } from 'express';
import { env } from '../config/env.js';
import { defineRoute } from './define-route.js';
import { paymentsController as c } from '../controllers/payments.controller.js';
import { checkPayment, startPayment } from '../dtos/payments.dto.js';

export const paymentsRouter = Router();
const M = '/payments';
const tags = ['Payments'];

defineRoute(paymentsRouter, M, {
  ...startPayment,
  method: 'post',
  path: '/encounters/:id',
  tags,
  permissions: ['payments:create'],
  summary: 'Start paying the consultation fee for a case a doctor has accepted',
  handler: c.start,
});

defineRoute(paymentsRouter, M, {
  ...checkPayment,
  method: 'get',
  path: '/:reference',
  tags,
  summary: 'Check a payment (verifies with Paystack if still pending)',
  handler: c.check,
});

// Development only: completes a payment when Paystack keys aren't configured.
if (!env.isProd) paymentsRouter.get('/dev/complete/:reference', c.devComplete);

/** Mounted in app.ts with a raw body parser (the signature covers the exact bytes). */
export const paystackWebhook = c.webhook;
