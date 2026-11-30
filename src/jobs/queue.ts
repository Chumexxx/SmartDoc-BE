import PgBoss from 'pg-boss';
import { env } from '../config/env.js';
import { logger } from '../core/logging/logger.js';
import { escalateOverdueHandoffs } from '../modules/handoffs/handoff.service.js';
import { escalateSupport, tidySupport } from '../modules/support/support.service.js';

let boss: PgBoss | null = null;

/**
 * Background jobs run on Postgres (pg-boss) so there's no extra infrastructure. The SLA sweep is a
 * cron singleton: with several API instances, only one runs it each minute.
 */
export async function startJobs() {
  boss = new PgBoss({ connectionString: env.DATABASE_URL, schema: 'pgboss' });
  boss.on('error', (err: unknown) => logger.error({ err }, 'Job queue error'));
  await boss.start();
  await boss.createQueue('handoff-sla-sweep');
  await boss.schedule('handoff-sla-sweep', '* * * * *');
  await boss.work('handoff-sla-sweep', async () => {
    const n = await escalateOverdueHandoffs();
    if (n) logger.info({ escalated: n }, 'Escalated overdue handoffs');
  });
  // Support: escalate tickets past their reply/resolution targets; resolve stale waits; close old resolved tickets.
  await boss.createQueue('support-sweep');
  await boss.schedule('support-sweep', '*/15 * * * *');
  await boss.work('support-sweep', async () => {
    const escalated = await escalateSupport();
    const tidied = await tidySupport();
    if (escalated || tidied.resolved || tidied.closed) logger.info({ escalated, ...tidied }, 'Support sweep');
  });
  logger.info('Background jobs started');
}

export async function stopJobs() {
  await boss?.stop({ graceful: true });
  boss = null;
}
