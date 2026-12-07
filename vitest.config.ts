import { defineConfig } from 'vitest/config';
import 'dotenv/config';

export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: ['tests/globalSetup.ts'],
    env: {
      NODE_ENV: 'test',
      // Tests always run against the separate test database, never the dev one.
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? '',
      STORAGE_LOCAL_DIR: './storage-test',
      ANTHROPIC_API_KEY: '',
    },
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Command-line scripts (seed, admin CLI, registry import) and the process entry point aren't app logic.
      exclude: ['src/scripts/**', 'src/server.ts', 'src/**/*.d.ts'],
      reporter: ['text-summary', 'json-summary', 'html'],
      // Coverage below these fails CI. Raise them as coverage grows; never lower them to make a change pass.
      thresholds: { lines: 94, statements: 94, functions: 86, branches: 80 },
    },
  },
});
