import { createServer } from 'node:http';
import { env } from './config/env.js';
import { initSentry, flushErrors, reportError } from './integrations/sentry.js';
import { createApp } from './app.js';
import { logger } from './utils/logger.js';
import { prisma } from './database/prisma.js';
import { closeRealtime, initRealtime } from './realtime/socket.js';
import { startJobs, stopJobs } from './jobs/queue.js';

// Error reporting starts before anything else, so even start-up failures reach Sentry.
initSentry();

/** Last-resort handlers: log, report, and exit so the process manager restarts a clean process. */
async function crash(kind: string, err: unknown) {
  logger.fatal({ err }, kind);
  reportError(err, { extra: { kind } });
  await flushErrors();
  process.exit(1);
}
process.on('unhandledRejection', (reason) => void crash('Unhandled promise rejection', reason));
process.on('uncaughtException', (err) => void crash('Uncaught exception', err));

async function main() {
  await prisma.$connect();
  const app = createApp();
  const server = createServer(app);
  initRealtime(server);
  await startJobs();

  server.listen(env.PORT, () => {
    logger.info(`SmartDoc API listening on ${env.API_PUBLIC_URL} (docs: /api/v1/openapi.json)`);
    if (!env.ANTHROPIC_API_KEY) logger.warn('ANTHROPIC_API_KEY not set — using the mock AI model');
    if (env.isProd && !env.SENTRY_DSN) logger.warn('SENTRY_DSN not set — production errors are only in the logs');
  });

  const shutdown = async (signal: string) => {
    logger.info(`${signal} received, shutting down`);
    server.close();
    await closeRealtime();
    await stopJobs();
    await prisma.$disconnect();
    await flushErrors();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => void crash('Failed to start', err));
