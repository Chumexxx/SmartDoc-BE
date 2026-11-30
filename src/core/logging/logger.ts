import pino from 'pino';
import { env } from '../../config/env.js';

/**
 * Health data must never reach logs. Request bodies are not logged at all, and these paths are
 * redacted in case a field slips into a log object.
 */
export const logger = pino({
  level: env.isTest ? 'silent' : env.isProd ? 'info' : 'debug',
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      '*.password',
      '*.passwordHash',
      '*.token',
      '*.refreshToken',
      '*.accessToken',
      '*.code',
      '*.body',
      '*.text',
      '*.transcript',
    ],
    censor: '[redacted]',
  },
  transport: env.isProd || env.isTest ? undefined : { target: 'pino-pretty', options: { colorize: true } },
});
