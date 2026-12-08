/** Configuration guard rails: settings meant only for testing can never be switched on in production. */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';

function loadConfig(env: Record<string, string>) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', '-e', "await import('./src/config/env.ts'); console.log('loaded')"], {
    env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', DATABASE_URL: 'postgresql://x@localhost/x', ...env },
    encoding: 'utf8',
  });
  return { ok: r.status === 0 && r.stdout.includes('loaded'), output: `${r.stdout}${r.stderr}` };
}

describe('RELAX_RATE_LIMITS (end-to-end test runs only)', () => {
  it('is refused in production', () => {
    const r = loadConfig({ NODE_ENV: 'production', RELAX_RATE_LIMITS: 'true' });
    expect(r.ok).toBe(false);
    expect(r.output).toMatch(/RELAX_RATE_LIMITS: must not be set in production/);
  });

  it('is allowed outside production, and off by default', () => {
    expect(loadConfig({ NODE_ENV: 'development', RELAX_RATE_LIMITS: 'true' }).ok).toBe(true);
    expect(loadConfig({ NODE_ENV: 'development' }).ok).toBe(true);
  });
});
