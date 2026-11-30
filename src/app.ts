import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { pinoHttp } from 'pino-http';
import { OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { env } from './config/env.js';
import { logger } from './core/logging/logger.js';
import { errorHandler, notFoundHandler } from './core/errors/error-handler.js';
import { generalLimiter } from './core/http/rate-limit.js';
import { registry } from './core/http/define-route.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { usersRouter } from './modules/users/users.routes.js';
import { patientsRouter } from './modules/patients/patients.routes.js';
import { notificationsRouter } from './modules/notifications/notifications.routes.js';
import { hospitalsRouter } from './modules/hospitals/hospitals.routes.js';
import { doctorsRouter } from './modules/doctors/doctors.routes.js';
import { encountersRouter } from './modules/encounters/encounters.routes.js';
import { filesRouter } from './modules/files/files.routes.js';
import { clinicalRouter } from './modules/clinical/clinical.routes.js';
import { appointmentsRouter } from './modules/appointments/appointments.routes.js';
import { paymentsRouter, paystackWebhook } from './modules/payments/payments.routes.js';
import { adminRouter } from './modules/admin/admin.routes.js';
import { auditRouter } from './modules/audit/audit.routes.js';
import { analyticsRouter } from './modules/analytics/analytics.routes.js';
import { supportRouter } from './modules/support/support.routes.js';
import { supportAdminRouter } from './modules/support/support-admin.routes.js';
import { supportMetricsRouter } from './modules/support/support-metrics.routes.js';
import { helpAdminRouter, helpRouter } from './modules/help/help.routes.js';

export function buildOpenApiDocument() {
  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'SmartDoc API',
      version: '2.0.0',
      description: 'AI-first patient intake, triage and doctor handoff. All endpoints except auth require a Bearer token.',
    },
    servers: [{ url: env.API_PUBLIC_URL }],
  });
}

export function createApp() {
  const app = express();
  app.set('trust proxy', 1); // behind one reverse proxy (Render/Fly/nginx) so req.ip is the client
  app.disable('x-powered-by');

  app.use(helmet());
  app.use(
    cors({
      origin(origin, cb) {
        // Native apps send no Origin header; browsers must be on the allowlist.
        if (!origin || env.CORS_ORIGINS.includes(origin)) return cb(null, true);
        cb(null, false);
      },
      credentials: true,
    }),
  );
  app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === '/health' }, serializers: { req: (r) => ({ method: r.method, url: r.url }) } }));

  // The payment webhook must see the raw body to verify Paystack's signature, so it is mounted before JSON parsing.
  app.post('/api/v1/payments/paystack/webhook', express.raw({ type: 'application/json', limit: '1mb' }), paystackWebhook);

  app.use(express.json({ limit: '200kb' }));
  app.use(cookieParser());

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  const doc = buildOpenApiDocument();
  app.get('/api/v1/openapi.json', (_req, res) => {
    res.json(doc);
  });

  const api = express.Router();
  api.use(generalLimiter);
  api.use('/auth', authRouter);
  api.use('/me', usersRouter);
  api.use('/me', patientsRouter);
  api.use('/me', notificationsRouter);
  api.use('/hospitals', hospitalsRouter);
  api.use('/doctors', doctorsRouter);
  api.use('/encounters', encountersRouter);
  api.use('/files', filesRouter);
  api.use('/clinical', clinicalRouter);
  api.use('/appointments', appointmentsRouter);
  api.use('/payments', paymentsRouter);
  api.use('/admin', adminRouter);
  api.use('/admin', auditRouter);
  api.use('/admin', analyticsRouter);
  api.use('/support', supportRouter);
  api.use('/help', helpRouter);
  api.use('/admin/support', supportMetricsRouter);
  api.use('/admin/support', supportAdminRouter);
  api.use('/admin/help', helpAdminRouter);
  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
