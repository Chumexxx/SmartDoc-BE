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
  },
});
