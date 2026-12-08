# SmartDoc API

SmartDoc is a mobile-first health platform for Nigeria. A patient describes how they feel to an AI assistant in **English, Pidgin, Yorùbá, Hausa or Igbo**. The assistant takes a structured history and triages the case on the South African Triage Scale (SATS). Anything urgent goes to a verified human doctor, who carries on by chat, voice note, photo or video, or a voice/video call, with the full history in front of them. Hospitals watch over their patients and their staff, and platform administrators run verification, accounts and analytics.

This repository is the backend. It is one of three:

| Repo | What it is |
|---|---|
| **SmartDoc-BE** (this one) | REST + realtime API, database, AI, triage, jobs |
| [SmartDoc-FE](https://github.com/Chumexxx/SmartDoc-FE) | React web app for every role |
| [SmartDoc-Mobile](https://github.com/Chumexxx/SmartDoc-Mobile) | Expo (React Native) app for iOS and Android |

**Stack:** Node.js 24, Express 5, TypeScript (ESM), PostgreSQL 16+ with Prisma, zod (with an OpenAPI document generated from it), Socket.IO, pg-boss for jobs (runs on Postgres, no Redis), Claude (Anthropic) for the assistant, LiveKit for calls, Paystack for payments.

---

## Contents

- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Scripts](#scripts)
- [Roles](#roles)
- [How a consultation flows](#how-a-consultation-flows)
- [Who can see a patient's record](#who-can-see-a-patients-record)
- [Admin console and analytics](#admin-console-and-analytics)
- [WhatsApp](#whatsapp)
- [Signing in without a password (patients)](#signing-in-without-a-password-patients)
- [Follow-up care](#follow-up-care)
- [Recording calls](#recording-calls)
- [Talking to the AI by voice](#talking-to-the-ai-by-voice)
- [Logging and error reporting](#logging-and-error-reporting)
- [Audit trail](#audit-trail)
- [Security model](#security-model)
- [Project layout](#project-layout)
- [API documentation and typed clients](#api-documentation-and-typed-clients)
- [Testing](#testing)
- [Before launch](#before-launch)

---


Development is test-driven: see [CONTRIBUTING.md](CONTRIBUTING.md) for writing the test first, how the tests work, and what CI requires before merging.

## Getting started

**Prerequisites:** Node.js 24+, PostgreSQL 16+ (18 is what development uses), npm.

```bash
# 1. Two databases: one for development, one the test suite may wipe
createdb smartdoc_dev
createdb smartdoc_test

# 2. Configure
cp .env.example .env        # set DATABASE_URL, TEST_DATABASE_URL and the secrets (each line is commented)

# 3. Install and migrate
npm install
npm run db:deploy           # applies every migration, including the append-only audit trigger

# 4. Run
npm run dev                 # http://localhost:4000 — spec at /api/v1/openapi.json
```

### Demo data

```bash
npm run db:seed
```

This creates hospitals with their administrators, doctors (one works at two hospitals), patients with consultation history, support tickets, help articles and the admin accounts. It writes their logins and authenticator (TOTP) secrets to `.seed-credentials.json`, which is git-ignored. Add each TOTP secret to an authenticator app to sign in as staff.

### The super admin

There is exactly one super admin, and it can only be created from the server. There is no endpoint for it:

```bash
SMARTDOC_SUPERADMIN_PASSWORD='…' npm run superadmin:create -- --email owner@example.ng --first Ada --last Obi
```

From the admin console, the super admin promotes existing verified users to **admin** and can demote them again. Admins manage patients, doctors and hospitals. They **cannot** create admins, act on other admins, or suspend, reset, sign out or delete the super admin.

## Configuration

Every variable is documented in [`.env.example`](.env.example). The app runs without the third-party keys and falls back to safe development behaviour:

| Missing key | Behaviour |
|---|---|
| `ANTHROPIC_API_KEY` | A built-in mock assistant with the same contract (it triages "chest pain" as RED, and so on) |
| `PAYSTACK_SECRET_KEY` | A development-only "complete payment" link |
| `LIVEKIT_*` | Call endpoints return 503 |
| `RECORDING_S3_*` | Calls can't be recorded (the apps hide the Record button) |
| `SMTP_HOST` | Emails, including one-time codes, are printed to the console |
| `SMS_PROVIDER=console` | SMS alerts are printed to the console |
| `STT_PROVIDER` / `TTS_PROVIDER` / `SPITCH_API_KEY` | Voice notes are kept for doctors but not transcribed, and replies are read by the device's own voice. See [Talking to the AI by voice](#talking-to-the-ai-by-voice) |
| `STORAGE_DRIVER=local` | Encrypted files go to a private local folder instead of S3 |

Other settings worth knowing about:

- `CARE_ACCESS_DAYS` (default 30) sets how long doctors keep access to a patient's record after a consultation closes. See [Who can see a patient's record](#who-can-see-a-patients-record).
- `ADMIN_IP_ALLOWLIST` limits `/api/v1/admin/*` to the listed IPs.
- `AI_MODEL` selects the Claude model.
- `LOG_LEVEL`, `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `SENTRY_TRACES_SAMPLE_RATE` and `RELEASE` control logging and error reporting. See [Logging and error reporting](#logging-and-error-reporting).

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | API with live reload |
| `npm run build`, then `npm start` | Compile to `dist/`, then run the compiled API (production). Run the build first: `npm start` alone fails with "Cannot find module dist/server.js". For development use `npm run dev`. |
| `npm test` | Vitest + supertest against `TEST_DATABASE_URL` (migrated automatically) |
| `npm run lint` / `npm run typecheck` | ESLint / `tsc --noEmit` |
| `npm run db:deploy` | Apply migrations |
| `npm run db:migrate:new` | Create a new migration after changing `prisma/schema.prisma` (development only; prompts for a name) |
| `npm run db:seed` | Demo data (see above) |
| `npm run openapi:write` | Write `openapi.json` for the web and mobile clients |
| `npm run superadmin:create` | Create the super admin |

## Roles

There are five platform roles. Inside a hospital, a membership role decides what a person may do **there**.

| Role | Who | Can |
|---|---|---|
| `PATIENT` | Members of the public | Health checks, consultations, payments, appointments, prescriptions, their own record, consent, data export and deletion |
| `DOCTOR` | MDCN-licensed doctors, always part of at least one hospital (invite-only) | Queue, accept cases, chat and call, handover notes, prescribing, appointments, their patients' records; join other hospitals and resign |
| `HOSPITAL` | Whoever runs the hospital's account (it can add co-administrators, each with their own login) | The hospital console: dashboard, cases, consenting patients, doctors (invite, verify, revoke access), settings and fees, the hospital's audit trail |
| `ADMIN` | SmartDoc operations | Verification, accounts, analytics and the platform audit trail. No clinical content. |
| `SUPER_ADMIN` | The platform owner (one account) | Everything an admin can do, plus promoting and demoting admins |

Two-step verification (TOTP, with one-time recovery codes) is optional for everyone and recommended for doctors, hospitals and admins. `MFA_REQUIRED_ROLES` makes it mandatory for chosen roles.

Permissions per role live in [`src/security/permissions.ts`](src/security/permissions.ts). For how hospitals, doctors and patients relate, see [docs/DATA_MODEL.md](docs/DATA_MODEL.md).

## How a consultation flows

1. **Intake.** The patient opens a consultation (`POST /encounters`) and chats. Voice notes, photos and short videos go through `/attachments`.
2. **Red-flag screen first.** Every patient message runs through a deterministic screen in all five languages ([`src/rules/red-flags.rules.ts`](src/rules/red-flags.rules.ts)). It looks for chest pain, stroke signs, heavy bleeding, seizures, suicidal intent, and danger signs in pregnancy and children. A RED match immediately:
   - shows emergency instructions (call 112, go to the nearest emergency department),
   - creates a handoff,
   - pages on-duty doctors by push and SMS.

   This happens before, and independently of, the AI.
3. **AI assessment.** Claude receives the whole conversation and the patient's profile. It replies in the patient's language and returns a SATS level as structured output. The more severe of the rule level and the AI level wins. RED, ORANGE and YELLOW are handed off automatically. If the AI is unavailable, the case goes straight to a doctor.
4. **Routing.** The patient's consented, preferred hospital goes first; otherwise the national pool of verified on-duty doctors. RED always goes to the pool. Every minute, a pg-boss job escalates cases that miss their response target: RED 2 min, ORANGE 10 min, YELLOW 60 min.
5. **The doctor.** A doctor accepts the case (`POST /clinical/encounters/:id/accept`, race-safe).
   - RED cases are never held for payment.
   - Other cases open once the Paystack consultation fee is paid.
   - The doctor approves or edits the AI handover note, chats and calls (LiveKit), issues PDF prescriptions and books follow-ups.

## Who can see a patient's record

Every record view is checked in [`src/security/policies.ts`](src/security/policies.ts), recorded in the audit trail, and visible to the patient (`GET /me/access-log`). Access has a recorded *basis*:

| Basis | Who | For how long |
|---|---|---|
| `SELF` | The patient | Always |
| `TREATING_DOCTOR` | A doctor who took one of the patient's consultations | While it is open and for `CARE_ACCESS_DAYS` after it closes |
| `CARE_TEAM` | Other doctors at a hospital where the patient was seen | Same window |
| `PENDING_CASE` | A doctor the case is currently offered to | While it waits |
| `HOSPITAL_CONSENT` | A hospital (and its doctors) the patient shared their full record with | Until the patient revokes consent |

Within that window, a doctor sees the patient's **entire history from every hospital and doctor**: consultations, handover notes, triage history, prescriptions and appointments. Consultations they didn't take are read-only. Only participants can post in a consultation. Admins never get clinical access.

## Admin console and analytics

Everything under `/api/v1/admin/*` requires the `ADMIN` or `SUPER_ADMIN` role, two-step verification where `MFA_REQUIRED_ROLES` requires it (set `ADMIN,SUPER_ADMIN` in production), and (if configured) an allowed IP.

**Accounts and verification**
- Hospital and MDCN licence verification, with the hospital's uploaded documents.
- Search accounts. Suspend, reactivate, reset MFA, delete (personal details are erased; clinical records are kept as the law requires), and sign out everywhere. Every action needs a reason, which goes into the audit trail.
- Account detail: hospital memberships, activity counts, devices currently signed in, recent actions, and **internal notes**, which only admins see and which can't be edited or deleted.

**Needs-attention queue** (`GET /admin/attention`)
- Lists pending hospitals, doctor licences, cases waiting past their triage target, and recent failed payments, oldest first.
- Each item has an ageing badge (*on time* / *due soon* / *overdue*) against the targets in [`src/models/sla.model.ts`](src/models/sla.model.ts). That file is the single source for every threshold.

**Analytics** (`GET /admin/analytics/*`). One period engine drives every section, so the screens always agree:

- `period`: `today`, `last_7`, `last_30`, `last_90`, `month`, `quarter`, `year`, or `custom` (with `from`/`to`).
- `compare`: `previous_period`, `previous_year` or `none`. Each number comes back as `{ current, previous, change, changePct }`.
- `groupBy`: `auto`, `day`, `week` (ISO weeks) or `month`.
- All periods are in Africa/Lagos time.

| Section | What it answers |
|---|---|
| `overview` | Consultations, emergencies, share reaching a doctor, share resolved by AI guidance, new and active patients, prescriptions, appointments, fees, verifications, with a time series |
| `clinical` | Triage mix and how it changes over time, top red flags, languages, channels, and a weekday × hour demand heatmap |
| `operations` | Median and 90th-percentile time for a doctor to accept, share within the triage target, and escalations, overall and per triage level; the live queue; doctors on duty |
| `funnel` | Of the people who signed up in the period: verified, started a health check, reached a doctor, paid (or emergency, waived), completed |
| `geography` | Patients, consultations, hospitals and on-duty doctors per state, with consultations per doctor to show where to recruit |
| `leaderboards` | Hospitals and doctors by cases, response time, share within target, prescriptions and fees |
| `revenue` | Fees collected, average fee, failures and failure rate, emergency waivers, over time |
| `export?table=` | Any table as CSV. Exports are audited, and cells are protected against spreadsheet formula injection |

Sections are cached for 60 seconds. They return aggregates only; no patient can be identified from them.

## WhatsApp

For many patients WhatsApp is their first and only way into SmartDoc: no app to download, no form to fill.

**How it works**
1. **First message.** A new number gets a patient account (WhatsApp has already verified the number). SmartDoc introduces itself and asks for consent under the NDPA. Nothing about their health is stored until they tap **I agree**.
2. **The same assistant.** Text, voice notes (transcribed with Spitch), photos and videos go into a normal consultation (channel `WHATSAPP`), with the same triage, emergency checks and doctor handoff as the apps. If they sent a voice note, the answer is also sent as audio.
3. **Replies come back on WhatsApp.** Everything the assistant, the doctor or SmartDoc posts in a WhatsApp consultation is relayed (`whatsapp-outbound.service.ts`).
   - Paying, joining a call and seeing a prescription open the web app through a **one-time sign-in link** (15 minutes, single use).
   - The doctor works in the app or on the web, with the full record.
4. **The 24-hour rule.** WhatsApp allows free-form messages only within 24 hours of the patient's last message. After that a reply is held, the patient gets the `smartdoc_new_message` template, and held replies are delivered as soon as they write back.
5. **Words patients can send:**

| Word | What it does |
|---|---|
| `HELP` | Lists what they can do |
| `NEW` | Starts a new consultation |
| `LINK` | Sends a sign-in link for the browser |
| `TAKEN` | Marks the latest medicine dose as taken |
| `BETTER`, `SAME`, `WORSE` | Answers a check-in |
| `STOP` / `START` | Turns WhatsApp messages off or back on |

6. **Their account.** They can sign in to the app or web with their phone number: the code arrives on WhatsApp. They can connect Google later to add an email.

**Setup**
1. In Meta Business Manager: verify the business, create a WhatsApp Business account, add a dedicated phone number, and get the display name approved.
2. Create a system user with a permanent token that has the `whatsapp_business_messaging` permission. Copy the token, the phone number ID and the WhatsApp Business account ID into the `WHATSAPP_*` settings, together with the app secret.
3. Add the webhook `{API_PUBLIC_URL}/api/v1/whatsapp/webhook` with your `WHATSAPP_VERIFY_TOKEN`, and subscribe to **messages**.
4. Submit these templates in WhatsApp Manager, language English (`en`), with exactly these names:

| Name | Category | Body to submit |
|---|---|---|
| `smartdoc_new_message` | Utility | `Hello {{1}}, you have a new message from {{2}} on SmartDoc. Reply to this message to read it.` |
| `smartdoc_dose_reminder` | Utility | `Hello {{1}}, it's time for your medicine: {{2}}. Reply TAKEN when you've taken it.` |
| `smartdoc_follow_up` | Utility | `Hello {{1}}, {{2}} asked us to check on you. How are you feeling since your consultation? Reply BETTER, SAME or WORSE.` |
| `smartdoc_sign_in_code` | Authentication | Meta's standard code template, with a "copy code" button |

## Signing in without a password (patients)

Patients can sign in with **Google** (web and mobile), **Apple** (iPhone), or their **phone number** with a one-time code. The code goes on WhatsApp if they use SmartDoc there, otherwise by SMS.
- The API verifies Google and Apple ID tokens itself, checking the signature, issuer and audience against `GOOGLE_CLIENT_IDS` and `APPLE_CLIENT_IDS`.
- A new account must accept the terms. If a patient with the same verified email already exists, Google or Apple is linked to that account instead of creating a second one.
- Doctors, hospitals and admins can't use these methods: they keep email, password and two-step verification. Patients who turned on two-step verification still get asked for it.
- Email is optional on accounts (WhatsApp and phone patients may have none). Paystack payments for them use an address on SmartDoc's own domain.

## Follow-up care

- **Medicine reminders.** When prescribing, the doctor can pick a schedule per medicine (1 to 4 times a day) together with the number of days.
  - Every dose becomes a reminder in Lagos time: once a day is 08:00, twice a day is 08:00 and 20:00.
  - A job every 5 minutes sends what's due, in-app, by push, and on WhatsApp with a **Taken** button. Reminders more than 2 hours late are skipped rather than sent late.
  - Patients tick off doses on the **Medicines** screen and can turn reminders off per prescription. Revoking a prescription cancels its remaining reminders.
- **Check-ins.** The treating doctor schedules one from the case panel ("in 3 days", with an optional note).
  - On the day, an hourly job asks the patient how they feel: in the app, and on WhatsApp with **Better**, **The same** and **Worse** buttons.
  - Better or the same: the doctor is told.
  - Worse: a new consultation opens with the assistant, which triages it as usual (emergencies included), and the doctor gets an urgent notification.

## Recording calls

Calls are recorded only when **both** people agree, during the call:

1. Either the doctor or the patient taps **Record call** (`POST /clinical/calls/:id/recording`). Asking counts as their consent.
2. The other person sees "Record this call?" and chooses **Allow recording** or **Don't record** (`POST …/recording/respond`). Nothing is recorded before that. Both consents are stored with their time.
3. A notice in the chat says the call is being recorded, and a red "Recording" indicator shows in the call. Either person can stop it (`POST …/recording/stop`); ending the call stops it too.
4. LiveKit records the room (audio only for voice calls) as MP4 to an S3-compatible bucket. When it finishes, LiveKit calls the webhook (`POST /api/v1/calls/livekit/webhook`, signature checked). SmartDoc downloads the file, stores it encrypted like all other media, posts it in the consultation, and deletes the bucket copy.
5. The recording is consultation media: the patient, their doctor and hospitals with the patient's consent can play it, through short-lived signed links, and every playback is audited. Requests, consents, declines, starts, stops and saves are all in the audit trail.

**Setup:** set `RECORDING_S3_BUCKET`, `RECORDING_S3_ACCESS_KEY`, `RECORDING_S3_SECRET` (plus `RECORDING_S3_REGION`, and `RECORDING_S3_ENDPOINT` for R2, Spaces or MinIO), and in the LiveKit project add a webhook pointing at `{API_PUBLIC_URL}/api/v1/calls/livekit/webhook`. Recordings are downloaded into memory before encryption, so very long video calls need a server with enough memory.

## Talking to the AI by voice

**No language to choose.** The app's screens are in English. Patients just type or speak in English, Pidgin, Yoruba, Hausa or Igbo. Spitch detects the language of voice notes, and the assistant detects the language of each message and replies in it, out loud as well when they spoke. The same applies on WhatsApp.

Patients who can't type, or would rather not, can speak to the assistant and hear its answers.

1. **Speaking.** The patient records a voice note in the chat. With `STT_PROVIDER=spitch` Spitch detects the spoken language itself (Nigerian English, Pidgin, Yoruba, Hausa or Igbo) and transcribes it, the transcript is stored encrypted next to the recording, and the AI answers what was said. If transcription is off or fails, nothing is lost: the voice note is kept for the doctor, and the AI asks the patient to type a short summary.
2. **Listening.** Every assistant and doctor reply has a **Listen** button, and patients can switch on **Read replies aloud** so each new answer plays automatically. With `TTS_PROVIDER=spitch` the server reads the reply in a natural Nigerian voice for that language (`POST /encounters/:id/messages/:messageId/speech`). The audio is generated once, stored encrypted like any other media, served through a short-lived signed link, and each playback is audited. Without a provider the endpoint answers `503 SPEECH_UNAVAILABLE`, and the apps fall back to the device's own voice. Where the device has no voice for Yoruba, Hausa or Igbo, the app says so rather than reading the text with an English voice.
3. **Capabilities.** `GET /encounters/voice` tells the apps which of the two is switched on, so they show the right hint.

[Spitch](https://spitch.app) is used because it is built for Nigerian languages. It is behind small adapters (`src/integrations/stt.client.ts`, `tts.client.ts`), so another provider can be added without touching the rest of the app. Speech quality in Yoruba, Hausa, Igbo and Pidgin should be checked by native speakers before launch.

**Voice notes on iPhones.** The web app records voice notes as AAC (MP4) where the browser supports it, because iPhones can't play WebM. Older browsers that can only record WebM still work, but those notes won't play on an iPhone.

## Logging and error reporting

**Logs.** [pino](https://getpino.io) writes structured logs:

| Environment | Default level | Format |
|---|---|---|
| Development | `debug` | Readable colour output |
| Production | `info` | One JSON line per event, ready for any log platform (Better Stack, Datadog, Grafana Loki, CloudWatch) |
| Tests | `silent` | None. Set `LOG_LEVEL=info` to debug a test run |

**Log files.** In development, logs are also written to `./logs` (git-ignored): `app.<date>.N.log` has everything, and `error.<date>.N.log` has only errors and crashes. There is a new file each day, and the last `LOG_RETENTION_DAYS` days (default 14) are kept. Each line is one JSON event. In production, files are off by default, because hosts collect stdout. Set `LOG_DIR` to write them there too. Read them with any text editor, or follow one live in PowerShell:

```powershell
Get-Content logs\error.*.log -Wait
```

Every request gets an id. It is returned in the `X-Request-Id` header, written on the access-log line, and included in every 500 response. A user who reports an error can quote it, and that leads straight to the log line and the Sentry event. A valid incoming `X-Request-Id` (from a proxy or load balancer) is kept. Access lines also carry the user id and role, the status code and the response time, and use `warn` for 4xx responses and `error` for 5xx.

Health data never reaches the logs. Request bodies are not logged, URLs are logged without their query string (signed file links carry signatures), and passwords, tokens, one-time codes, message text and transcripts are redacted wherever they appear in a log object.

**Error reporting.** Set `SENTRY_DSN` in staging and production. Reported events are:

- unexpected errors in requests, that is anything that becomes a 500. Expected outcomes (validation errors, 4xx responses) are not reported;
- failed background jobs (handoff SLA sweep, support sweep), tagged with the job name;
- crashes: an unhandled rejection or uncaught exception is logged as `fatal`, reported and flushed, and then the process exits so your process manager restarts it cleanly.

Events are scrubbed before they leave the server: no request bodies, cookies, query strings, auth or support-token headers, stack-frame variables, database query values or AI prompts. The user is identified by id and role only. Set `RELEASE` to the git SHA so each error shows the release it came from, and `SENTRY_ENVIRONMENT=staging` on staging.

The web and mobile apps report their own errors to Sentry too. See their READMEs (`VITE_SENTRY_DSN`, `EXPO_PUBLIC_SENTRY_DSN`).

## Audit trail

- **Append-only.** A database trigger rejects UPDATE, DELETE and TRUNCATE on `AuditLog`.
- **Tamper-evident.** Every entry stores a SHA-256 hash of its contents chained to the previous entry's hash. Appends are serialised with a Postgres advisory lock. `GET /admin/audit/verify` recomputes the chain and reports the first entry that was altered, inserted or removed.
- **Searchable.** Admins see the whole platform; hospital managers see their hospital; patients see who opened their record. There are filters (who, what, which patient, health-data-only, date range), and you can export to CSV. Reading the trail is itself audited.

## Security model

- **Access control.** Each role maps to permissions. Every route declares what it needs through `defineRoute` ([`src/routes/define-route.ts`](src/routes/define-route.ts)), and authentication is required unless a route is explicitly marked `public`.
- **Validation.** zod validates every input with strict DTOs, so clients can't set fields they shouldn't. For example, nobody can change their own role.
- **Two-step verification:** authenticator codes are single-use; ten one-time recovery codes (keyed hashes); changing the authenticator, new recovery codes and turning it off all need the password plus a code, and each sends a security email; five wrong codes lock the account for 15 minutes.
- **Sessions:**
  - argon2id password hashes;
  - 15-minute access tokens;
  - rotating refresh tokens, where reusing an old one revokes the whole session family;
  - on the web, the refresh token is an httpOnly, SameSite=strict cookie;
  - five failed logins lock the account for 15 minutes;
  - one-time codes are hashed, with five attempts.
- **Encryption at rest (AES-256-GCM):** message bodies, transcripts, clinical summaries, addresses, phone numbers, insurance numbers, MFA secrets and every uploaded file.
- **Files** are never public. They're served only through 5-minute signed URLs after a policy check, and the type is checked from the file's bytes, with size limits.
- **Hardening:** helmet, a CORS allowlist, rate limits on auth and AI endpoints, idempotency keys on messages (used by the mobile offline outbox), and logs with patient data redacted.
- **Data protection (NDPA 2023):** explicit consent at sign-up, per-hospital consent that can be granted and revoked, data export (`/me/export`) and account deletion (`/me/delete-account`).

## Project layout

The code is organised by layer, and a request always flows the same way:

```
routes  ->  controllers  ->  services  ->  repositories  ->  Prisma
(table)     (one call)       (rules, audit,    (all queries)
                              DTO mapping)
```

```
prisma/
  schema.prisma          data model
  migrations/            SQL migrations (audit trigger, hash chain, full-text search, ...)
src/
  app.ts, server.ts      Express app; HTTP and Socket.IO server
  routes/                one route table per area, mounted in routes/index.ts; define-route.ts (auth, MFA, permissions, validation, OpenAPI)
  controllers/           one line per endpoint: request -> service
  services/              business rules, audit trail, response mapping
  repositories/          every database query
  dtos/                  request/response schemas (contracts) and row -> response mappers
  models/                domain types and constants (triage, SLAs, support, request context)
  rules/                 pure business rules (red-flag screening, support priority and redaction)
  middleware/            authentication and permission guards, rate limits
  errors/                AppError and the error handler
  security/              roles and permissions, record-level policies, encryption
  integrations/          email, SMS, push, LiveKit, Paystack, LLM, speech-to-text, file storage
  config/                environment, support settings, AI prompts
  database/              Prisma client, seed content
  jobs/                  background jobs (handoff and support escalation)
  realtime/              Socket.IO
  utils/                 logger, CSV, date ranges and metrics, HTTP response helpers
  scripts/               seed, super admin, OpenAPI writer
tests/                   Vitest + supertest suites
docs/ARCHITECTURE.md     what each folder holds and the conventions
docs/DATA_MODEL.md       entities, relationships and who can see what
```

## API documentation and typed clients

The OpenAPI document is generated from the same zod schemas the routes validate with, so it can't drift from the server:

- live at `GET /api/v1/openapi.json`;
- written to `openapi.json` by `npm run openapi:write`.

The web and mobile apps generate their typed clients from that file (`npm run api:types` in each). After changing a route, run `openapi:write` here, then `api:types` there.

## Testing

```bash
npm test
```

The suites cover:

- the RBAC matrix (every route × every role);
- record-level policies, including the care window and full-history access;
- hospital co-administrators, doctors revoked or resigning (cases re-queued, access cut), joining a second hospital;
- two-step verification: single-use codes, recovery codes, change and turn off;
- the super admin / admin hierarchy;
- auth (refresh-token reuse, OTP lockout, MFA);
- red flags in all five languages;
- triage → handoff → SLA escalation with the mock AI;
- media uploads;
- audit tamper detection;
- the analytics period engine and every analytics endpoint.

The test database is migrated automatically before each run.

## Before launch

These need people, not code:

- **Clinical review** of [`src/config/ai-prompts.ts`](src/config/ai-prompts.ts) and the red-flag rules by Nigerian clinicians.
- **Native-speaker review** of every Yorùbá, Hausa, Igbo and Pidgin phrase (search the code for `⚠️`).
- **Speech-to-text.** Voice notes are stored and played back but not yet transcribed. Plug a provider that handles Nigerian languages into `src/integrations/stt.client.ts`.
- **Several API instances** need a shared store for the rate limiter, which is in memory today.
- **Dependencies.** The remaining `npm audit` items come from Prisma 6 CLI tooling, which isn't used at request time. `xlsx` (used only to read uploaded staff rosters) has known advisories: consider SheetJS's own distribution or CSV-only uploads.

## Contributors

- (https://github.com/Chumexxx) (obasyemeka@gmail.com) - Backend Developer
- (https://github.com/hanklikesmatcha) (hank.likes.matcha@gmail.com) - AI Developer
