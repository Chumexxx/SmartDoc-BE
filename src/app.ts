import { randomUUID } from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { pinoHttp } from 'pino-http';
import { OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { env } from './config/env.js';
import { logger, safePath } from './utils/logger.js';
import { errorHandler, notFoundHandler } from './errors/error-handler.js';
import { registry } from './routes/define-route.js';
import { apiRouter } from './routes/index.js';
import { paystackWebhook } from './routes/payments.routes.js';
import { livekitWebhook } from './routes/clinical.routes.js';
import { whatsappWebhookReceive, whatsappWebhookVerify } from './routes/whatsapp.routes.js';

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
  // One access-log line per request, tagged with a request id that is also returned in X-Request-Id and in 500
  // responses, so a user's report ("request id ...") leads straight to the log line and the Sentry event.
  app.use(
    pinoHttp({
      logger,
      genReqId(req, res) {
        const incoming = req.headers['x-request-id'];
        const id = typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
        res.setHeader('X-Request-Id', id);
        return id;
      },
      autoLogging: { ignore: (req) => req.url === '/health' },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
      customProps: (req) => {
        const auth = (req as express.Request).auth;
        return auth ? { userId: auth.userId, role: auth.role } : {};
      },
      serializers: { req: (r) => ({ id: r.id, method: r.method, url: safePath(r.url) }), res: (r) => ({ statusCode: r.statusCode }) },
    }),
  );

  // The payment webhook must see the raw body to verify Paystack's signature, so it is mounted before JSON parsing.
  app.post('/api/v1/payments/paystack/webhook', express.raw({ type: 'application/json', limit: '1mb' }), paystackWebhook);
  // LiveKit sends application/webhook+json, signed with the API secret: recordings finishing.
  app.post('/api/v1/calls/livekit/webhook', express.raw({ type: '*/*', limit: '1mb' }), livekitWebhook);
  // WhatsApp: patients chatting with SmartDoc (signed by Meta with the app secret).
  app.get('/api/v1/whatsapp/webhook', whatsappWebhookVerify);
  app.post('/api/v1/whatsapp/webhook', express.raw({ type: '*/*', limit: '2mb' }), whatsappWebhookReceive);

  app.use(express.json({ limit: '200kb' }));
  app.use(cookieParser());

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  const doc = buildOpenApiDocument();
  app.get('/api/v1/openapi.json', (_req, res) => {
    res.json(doc);
  });

  app.use('/api/v1', apiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
