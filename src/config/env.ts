import 'dotenv/config';
import { z } from 'zod';

const isProd = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';

/** In production a secret must be set; in dev/test a deterministic fallback keeps the app runnable. */
const secret = (devFallback: string) =>
  isProd ? z.string().min(32, 'must be at least 32 characters') : z.string().min(1).default(devFallback);

const csv = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean),
  );

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  API_PUBLIC_URL: z.string().url().default('http://localhost:4000'),
  WEB_APP_URL: z.string().url().default('http://localhost:5173'),
  CORS_ORIGINS: csv,

  DATABASE_URL: z.string().min(1),

  JWT_ACCESS_SECRET: secret('dev-access-secret-change-me-dev-access-secret'),
  JWT_REFRESH_SECRET: secret('dev-refresh-secret-change-me-dev-refresh-secret'),
  FILE_URL_SECRET: secret('dev-file-secret-change-me-dev-file-secret-000'),
  // 32 bytes base64. Dev fallback is a fixed key so local data stays readable across restarts.
  DATA_ENCRYPTION_KEY: isProd
    ? z.string().refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64')
    : z.string().default('ZGV2LW9ubHkta2V5LWRvLW5vdC11c2UtaW4tcHJvZCE='),
  ADMIN_IP_ALLOWLIST: csv,
  // Roles that MUST use two-step verification (e.g. ADMIN,SUPER_ADMIN). Empty = optional for everyone, recommended for staff.
  MFA_REQUIRED_ROLES: csv.pipe(z.array(z.enum(['PATIENT', 'DOCTOR', 'HOSPITAL', 'ADMIN', 'SUPER_ADMIN']))),

  ANTHROPIC_API_KEY: z.string().default(''),
  AI_MODEL: z.string().default('claude-opus-5-5'),

  // Voice: patients can talk to the AI (speech-to-text) and hear its answers (text-to-speech) in their language.
  STT_PROVIDER: z.enum(['none', 'spitch']).default('none'),
  TTS_PROVIDER: z.enum(['none', 'spitch']).default('none'),
  SPITCH_API_KEY: z.string().default(''),

  LIVEKIT_URL: z.string().default(''),
  LIVEKIT_API_KEY: z.string().default(''),
  LIVEKIT_API_SECRET: z.string().default(''),
  // Call recording (opt-in, both people must agree). LiveKit writes the recording to this S3-compatible bucket;
  // SmartDoc then moves it into its own encrypted storage and deletes the bucket copy. Empty = recording off.
  RECORDING_S3_BUCKET: z.string().default(''),
  RECORDING_S3_REGION: z.string().default('auto'),
  /** For S3-compatible services (Cloudflare R2, DigitalOcean Spaces, MinIO). Empty = AWS S3. */
  RECORDING_S3_ENDPOINT: z.string().default(''),
  RECORDING_S3_ACCESS_KEY: z.string().default(''),
  RECORDING_S3_SECRET: z.string().default(''),

  PAYSTACK_SECRET_KEY: z.string().default(''),
  DEFAULT_CONSULTATION_FEE_KOBO: z.coerce.number().int().positive().default(500000),
  // How long after a consultation closes its doctor (and that hospital's doctors) keep access to the patient's record
  CARE_ACCESS_DAYS: z.coerce.number().int().min(0).max(365).default(30),

  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.coerce.number().int().default(587),
  SMTP_USER: z.string().default(''),
  SMTP_PASSWORD: z.string().default(''),
  EMAIL_FROM: z.string().default('SmartDoc <no-reply@smartdoc.ng>'),

  SMS_PROVIDER: z.enum(['console', 'termii']).default('console'),
  TERMII_API_KEY: z.string().default(''),
  TERMII_SENDER_ID: z.string().default('SmartDoc'),

  STORAGE_DRIVER: z.enum(['local']).default('local'),
  STORAGE_LOCAL_DIR: z.string().default('./storage'),

  // Logging and error reporting
  /** trace | debug | info | warn | error | fatal | silent. Default: debug in development, info in production, silent in tests. */
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).optional(),
  /** Sentry project DSN. Empty = error reporting off (development). Set it in production and staging. */
  SENTRY_DSN: z.string().url().optional().or(z.literal('').transform(() => undefined)),
  SENTRY_ENVIRONMENT: z.string().optional(),
  /** Share of requests traced for performance (0 to 1). Errors are always reported. */
  SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0),
  /** Build or git SHA, so errors show which release they came from. */
  RELEASE: z.string().optional(),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:');
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}

export const env = { ...parsed.data, isProd, isTest };
export type Env = typeof env;
