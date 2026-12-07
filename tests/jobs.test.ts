/**
 * Background jobs: each is scheduled on the right cadence, calls the right service, and a failure is reported and
 * re-thrown so pg-boss retries it. pg-boss itself is replaced by a recorder; the services by spies.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  schedules: new Map<string, string>(),
  workers: new Map<string, () => Promise<void>>(),
  queues: [] as string[],
  onError: null as ((e: unknown) => void) | null,
  started: 0,
  stopped: [] as unknown[],
  escalateOverdueHandoffs: vi.fn(async () => 0),
  escalateSupport: vi.fn(async () => 0),
  tidySupport: vi.fn(async () => ({ resolved: 0, closed: 0 })),
  sendDueReminders: vi.fn(async () => 0),
  sendDueFollowUps: vi.fn(async () => 0),
  reportError: vi.fn(),
}));

vi.mock('pg-boss', () => ({
  default: class {
    on(event: string, fn: (e: unknown) => void) {
      if (event === 'error') h.onError = fn;
    }
    async start() {
      h.started++;
    }
    async createQueue(name: string) {
      h.queues.push(name);
    }
    async schedule(name: string, cron: string) {
      h.schedules.set(name, cron);
    }
    async work(name: string, fn: () => Promise<void>) {
      h.workers.set(name, fn);
    }
    async stop(opts: unknown) {
      h.stopped.push(opts);
    }
  },
}));
vi.mock('../src/services/handoffs.service.js', () => ({ escalateOverdueHandoffs: h.escalateOverdueHandoffs }));
vi.mock('../src/services/support.service.js', () => ({ escalateSupport: h.escalateSupport, tidySupport: h.tidySupport }));
vi.mock('../src/services/care.service.js', () => ({ careService: { sendDueReminders: h.sendDueReminders, sendDueFollowUps: h.sendDueFollowUps } }));
vi.mock('../src/integrations/sentry.js', () => ({ reportError: h.reportError }));

const { startJobs, stopJobs } = await import('../src/jobs/queue.js');

beforeEach(async () => {
  h.schedules.clear();
  h.workers.clear();
  h.queues.length = 0;
  vi.clearAllMocks();
  await startJobs();
});

describe('background jobs', () => {
  it('are scheduled on their cadences', () => {
    expect(Object.fromEntries(h.schedules)).toEqual({
      'handoff-sla-sweep': '* * * * *',
      'support-sweep': '*/15 * * * *',
      'dose-reminders': '*/5 * * * *',
      'follow-ups': '0 * * * *',
    });
    expect(h.queues).toEqual([...h.schedules.keys()]);
  });

  it('each job runs its service', async () => {
    h.escalateOverdueHandoffs.mockResolvedValueOnce(2);
    h.escalateSupport.mockResolvedValueOnce(1);
    h.tidySupport.mockResolvedValueOnce({ resolved: 1, closed: 0 });
    h.sendDueReminders.mockResolvedValueOnce(3);
    h.sendDueFollowUps.mockResolvedValueOnce(1);
    for (const run of h.workers.values()) await run();
    expect(h.escalateOverdueHandoffs).toHaveBeenCalledTimes(1);
    expect(h.escalateSupport).toHaveBeenCalledTimes(1);
    expect(h.tidySupport).toHaveBeenCalledTimes(1);
    expect(h.sendDueReminders).toHaveBeenCalledTimes(1);
    expect(h.sendDueFollowUps).toHaveBeenCalledTimes(1);
    // Quiet runs (nothing to do) also succeed.
    for (const run of h.workers.values()) await run();
  });

  it('a failed run is reported with the job name and re-thrown so it is retried', async () => {
    const boom = new Error('database down');
    h.sendDueReminders.mockRejectedValueOnce(boom);
    await expect(h.workers.get('dose-reminders')!()).rejects.toBe(boom);
    expect(h.reportError).toHaveBeenCalledWith(boom, { job: 'dose-reminders' });
  });

  it('queue-level errors are reported too', () => {
    const err = new Error('connection lost');
    h.onError!(err);
    expect(h.reportError).toHaveBeenCalledWith(err, { job: 'queue' });
  });

  it('stops gracefully, and stopping twice is harmless', async () => {
    await stopJobs();
    await stopJobs();
    expect(h.stopped.at(-1)).toEqual({ graceful: true });
  });
});
