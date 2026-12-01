import PgBoss from 'pg-boss';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { reportError } from '../integrations/sentry.js';
import { escalateOverdueHandoffs } from '../services/handoffs.service.js';
import { escalateSupport, tidySupport } from '../services/support.service.js';

let boss: PgBoss | null = null;

/**
 * Background jobs run on Postgres (pg-boss) so there's no extra infrastructure. The SLA sweep is a
 * cron singleton: with several API instances, only one runs it each minute.
 */
export async function startJobs() {
  boss = new PgBoss({ connectionString: env.DATABASE_URL, schema: 'pgboss' });
  boss.on('error', (err: unknown) => {
    logger.error({ err }, 'Job queue error');
    reportError(err, { job: 'queue' });
  });
  await boss.start();
  await boss.createQueue('handoff-sla-sweep');
  await boss.schedule('handoff-sla-sweep', '* * * * *');
  await boss.work('handoff-sla-sweep', reported('handoff-sla-sweep', async () => {
    const n = await escalateOverdueHandoffs();
    if (n) logger.info({ escalated: n }, 'Escalated overdue handoffs');
  }));
  // Support: escalate tickets past their reply/resolution targets; resolve stale waits; close old resolved tickets.
  await boss.createQueue('support-sweep');
  await boss.schedule('support-sweep', '*/15 * * * *');
  await boss.work('support-sweep', reported('support-sweep', async () => {
    const escalated = await escalateSupport();
    const tidied = await tidySupport();
    if (escalated || tidied.resolved || tidied.closed) logger.info({ escalated, ...tidied }, 'Support sweep');
  }));
  logger.info('Background jobs started');
}

/** Log and report a failed run (pg-boss then retries it), with the job name so failures are easy to find. */
function reported(job: string, run: () => Promise<void>) {
  return async () => {
    try {
      await run();
    } catch (err) {
      logger.error({ err, job }, 'Job failed');
      reportError(err, { job });
      throw err;
    }
  };
}

export async function stopJobs() {
  await boss?.stop({ graceful: true });
  boss = null;
}
