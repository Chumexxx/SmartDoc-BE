import { createServer } from 'node:http';
import { env } from './config/env.js';
import { createApp } from './app.js';
import { logger } from './core/logging/logger.js';
import { prisma } from './core/database/prisma.js';
import { closeRealtime, initRealtime } from './realtime/socket.js';
import { startJobs, stopJobs } from './jobs/queue.js';

async function main() {
  await prisma.$connect();
  const app = createApp();
  const server = createServer(app);
  initRealtime(server);
  await startJobs();

  server.listen(env.PORT, () => {
    logger.info(`SmartDoc API listening on ${env.API_PUBLIC_URL} (docs: /api/v1/openapi.json)`);
    if (!env.ANTHROPIC_API_KEY) logger.warn('ANTHROPIC_API_KEY not set — using the mock AI model');
  });

  const shutdown = async (signal: string) => {
    logger.info(`${signal} received, shutting down`);
    server.close();
    await closeRealtime();
    await stopJobs();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to start');
  process.exit(1);
});
