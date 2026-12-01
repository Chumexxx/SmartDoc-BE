import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { pinoHttp } from 'pino-http';
import { OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { env } from './config/env.js';
import { logger } from './utils/logger.js';
import { errorHandler, notFoundHandler } from './errors/error-handler.js';
import { generalLimiter } from './middleware/rate-limit.middleware.js';
import { registry } from './routes/define-route.js';
import { authRouter } from './routes/auth.routes.js';
import { usersRouter } from './routes/users.routes.js';
import { patientsRouter } from './routes/patients.routes.js';
import { notificationsRouter } from './routes/notifications.routes.js';
import { hospitalsRouter } from './routes/hospitals.routes.js';
import { doctorsRouter } from './routes/doctors.routes.js';
import { encountersRouter } from './routes/encounters.routes.js';
import { filesRouter } from './routes/files.routes.js';
import { clinicalRouter } from './routes/clinical.routes.js';
import { appointmentsRouter } from './routes/appointments.routes.js';
import { paymentsRouter, paystackWebhook } from './routes/payments.routes.js';
import { adminRouter } from './routes/admin.routes.js';
import { auditRouter } from './routes/audit.routes.js';
import { analyticsRouter } from './routes/analytics.routes.js';
import { supportRouter } from './routes/support.routes.js';
import { supportDeskRouter } from './routes/support-desk.routes.js';
import { helpAdminRouter, helpRouter } from './routes/help.routes.js';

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
  api.use('/admin/support', supportDeskRouter);
  api.use('/admin/help', helpAdminRouter);
  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
