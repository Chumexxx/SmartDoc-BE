import { execSync } from 'node:child_process';
import 'dotenv/config';

/**
 * Bring the test database up to date with migrations (non-destructive). Tests create their own
 * uniquely-named data, so they don't depend on an empty database.
 */
export default function setup() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !url.includes('test')) throw new Error('Set TEST_DATABASE_URL to a database whose name contains "test"');
  execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: url }, stdio: 'ignore' });
}
