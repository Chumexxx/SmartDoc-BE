import { join } from 'node:path';
import pino from 'pino';
import { env } from '../config/env.js';

/**
 * Structured logs, wherever they're useful:
 *  - Development: readable colour output in the terminal, and log files in LOG_DIR (default ./logs):
 *      app.YYYY-MM-DD.log    everything at LOG_LEVEL and above, one JSON line per event
 *      error.YYYY-MM-DD.log  errors and crashes only
 *    A new file each day; the last LOG_RETENTION_DAYS days are kept.
 *  - Production: one JSON line per event on stdout (your host collects it). Set LOG_DIR to also write files.
 *  - Tests: silent.
 *
 * Health data must never reach logs. Request bodies are not logged at all, URLs are logged without their query
 * string (signed file links carry signatures), and these paths are redacted in case a field slips into a log object.
 */
const level = env.LOG_LEVEL ?? (env.isTest ? 'silent' : env.isProd ? 'info' : 'debug');
const logDir = env.isTest ? '' : (env.LOG_DIR ?? (env.isProd ? '' : './logs'));

async function destinations(): Promise<pino.StreamEntry[]> {
  if (env.isTest) return [];
  const out: pino.StreamEntry[] = [];
  if (env.isProd) {
    out.push({ level: level as pino.Level, stream: process.stdout });
  } else {
    // A dev-only package, so it is loaded only outside production.
    const { default: pretty } = await import('pino-pretty');
    out.push({ level: level as pino.Level, stream: pretty({ colorize: true, translateTime: 'SYS:HH:MM:ss' }) });
  }
  if (logDir) {
    const { default: roll } = await import('pino-roll');
    const file = async (name: string) =>
      roll({ file: join(logDir, name), frequency: 'daily', dateFormat: 'yyyy-MM-dd', extension: '.log', mkdir: true, limit: { count: env.LOG_RETENTION_DAYS } });
    out.push({ level: level as pino.Level, stream: await file('app') });
    out.push({ level: 'error', stream: await file('error') });
  }
  return out;
}

const streams = await destinations();

export const logger = pino(
  {
    level,
    base: { service: 'smartdoc-api', env: env.NODE_ENV, ...(env.RELEASE ? { release: env.RELEASE } : {}) },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-support-token"]',
        'res.headers["set-cookie"]',
        // Both top-level (logger.info({ password })) and one level down (logger.info({ input: { password } })).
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
        // One-time codes are logged as `code` at the top level. Not `*.code`: that would also hide error codes
        // such as err.code = "EADDRINUSE", which you need when something breaks.
        'code',
        'otp',
        '*.otp',
        'body',
        '*.body',
        'text',
        '*.text',
        'transcript',
        '*.transcript',
      ],
      censor: '[redacted]',
    },
  },
  streams.length ? pino.multistream(streams) : undefined,
);

/** Write out anything still buffered (call before the process exits). */
export const flushLogs = () => new Promise<void>((resolve) => logger.flush(() => resolve()));

/** Where log files are written, or null when file logging is off. */
export const logFilesDir = logDir || null;

/** Path without query string, safe to log or report. */
export const safePath = (url: string) => url.split('?')[0];
