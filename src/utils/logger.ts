import pino from 'pino';
import { env } from '../config/env.js';

/**
 * Structured JSON logs (one line per event) in production, readable colour output in development, silent in tests.
 *
 * Health data must never reach logs. Request bodies are not logged at all, URLs are logged without their query
 * string (signed file links carry signatures), and these paths are redacted in case a field slips into a log object.
 * Override the level with LOG_LEVEL (for example LOG_LEVEL=debug in staging, or LOG_LEVEL=info in a test run you are
 * debugging).
 */
export const logger = pino({
  level: env.LOG_LEVEL ?? (env.isTest ? 'silent' : env.isProd ? 'info' : 'debug'),
  base: { service: 'smartdoc-api', env: env.NODE_ENV, ...(env.RELEASE ? { release: env.RELEASE } : {}) },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: { level: (label) => ({ level: label }) },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-support-token"]',
      'res.headers["set-cookie"]',
      // Both top-level (logger.info({ code })) and one level down (logger.info({ input: { code } })).
      'password',
      '*.password',
      'passwordHash',
      '*.passwordHash',
      'token',
      '*.token',
      'refreshToken',
      '*.refreshToken',
      'accessToken',
      '*.accessToken',
      'code',
      '*.code',
      'body',
      '*.body',
      'text',
      '*.text',
      'transcript',
      '*.transcript',
    ],
    censor: '[redacted]',
  },
  transport: env.isProd || env.isTest ? undefined : { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:HH:MM:ss' } },
});

/** Path without query string, safe to log or report. */
export const safePath = (url: string) => url.split('?')[0];
