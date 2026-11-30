# SmartDoc API: architecture

Every feature module has the same layers, and dependencies only point down:

```
routes  →  controller  →  service  →  repository  →  Prisma (PostgreSQL)
             │               │
             └── dto ────────┴── model
```

| Layer | File | Does | Never does |
|---|---|---|---|
| **Routes** | `<module>.routes.ts` | The route table: method, path, contract, who may call it (`permissions`, `public`, `admin`, `allowWithoutMfa`), middleware (rate limits, uploads), and which controller method handles it. | Logic of any kind. |
| **DTOs / contracts** | `<module>.dto.ts` | zod schemas for what each route accepts and returns, grouped as *contracts* (`{ params?, query?, body?, response? }`), plus mappers from database rows to response shapes. The same schemas validate requests and generate the OpenAPI document. | Database access. |
| **Controller** | `<module>.controller.ts` | HTTP: reads the typed request context, calls services, writes the audit entry, shapes the reply, deals with cookies, headers and file downloads. Types come from the contract: `CtxOf<typeof contract>` and `ResOf<typeof contract>`. | Business rules or database access. |
| **Service** | `<module>.service.ts` (or a focused `*-something.service.ts`) | Business rules: who may do what to which record, state changes, notifications, emails. Throws `AppError`s. | Express `req`/`res`, or Prisma calls. |
| **Repository** | `<module>.repository.ts` | All database access for the module: Prisma queries and parameterised SQL, transactions and atomic claims. | Business decisions. |
| **Model** | `<module>.model.ts` (or `*.config.ts` / `*.rules.ts`) | Domain types, constants, Prisma include shapes, pure rules (e.g. priority keywords, SLA targets). | I/O. |

## Shared code

```
src/
  app.ts, server.ts            Express app and HTTP / realtime server
  config/env.ts                typed, validated environment
  core/
    database/prisma.ts         the Prisma client
    errors/app-error.ts        AppError and helpers (badRequest, notFound, ...)
    errors/error-handler.ts    the single Express error middleware (errors → { error: { code, message, details } })
    http/define-route.ts       defineRoute: auth, MFA, IP allowlist, permissions, validation, OpenAPI; contract types
    http/rate-limit.ts         rate limiters
    http/csv.ts                CSV export (formula-injection safe)
    logging/logger.ts          pino, with patient data redacted
    security/crypto.ts         AES-256-GCM, hashing, HMAC, tokens
    access/permissions.ts      role → permissions; MFA_REQUIRED_ROLES / MFA_RECOMMENDED_ROLES
    access/policies.ts         record-level rules ("may this person see this patient / consultation?")
    access/access.repository.ts the data those rules read
  middleware/auth.middleware.ts bearer-token authentication and the guards defineRoute uses
  integrations/                email, SMS, LiveKit, Paystack, Expo push
  jobs/queue.ts                pg-boss schedules (handoff SLA sweep, support sweep)
  realtime/socket.ts           Socket.IO rooms and events
  modules/<feature>/           the layers above
  scripts/                     command-line tools (super admin, demo seed, OpenAPI writer)
```

## Modules

| Module | Covers |
|---|---|
| `auth` | Sign-up, email verification, sign-in (with lockout), sessions (`token.service`), one-time codes (`otp.service`), passwords, two-step verification (`mfa.service` for TOTP and recovery codes, `mfa-settings.service` for the user's settings), hospital invitations. `credentials.repository` holds sessions, codes and two-step state. |
| `users` | The signed-in user's account, consent, access log, data export, account deletion (`account-deletion.service`, which also closes hospitals). |
| `patients` | The patient's medical profile and history. |
| `notifications` | In-app, realtime and push notifications; the user's notifications and devices. |
| `encounters` | Consultations: start, list, messages, media, read receipts, request a doctor, close. `message.service` stores and broadcasts messages. |
| `ai` | The assistant: intake turns, triage, handover notes (`ai.service`), the Claude adapter (`llm.client`), speech-to-text (`stt.client`), prompts. |
| `triage` | SATS levels and response targets (`triage.model`), the red-flag rules in five languages (`red-flags.rules`). |
| `handoffs` | The doctor queue: routing, SLA escalation, accepting cases, re-queueing when a doctor leaves. |
| `clinical` | Doctors' side: queue and case sheet (`clinical.service`), prescriptions, calls, patient records with an access basis. |
| `hospitals` | Hospital accounts: details, documents, doctors and co-administrators (`membership.service`, `invite.service`), monitoring, the hospital audit trail, closing the account. |
| `doctors` | Duty, profile, directory, availability, my hospitals, resigning. |
| `appointments` | Booking, listing and changing appointments. |
| `payments` | Consultation fees via Paystack (idempotent settlement, webhook). |
| `files` | Private encrypted storage and signed download links. |
| `audit` | The append-only, hash-chained audit trail: writer, chain verification, search, CSV export. |
| `admin` | Platform administration: accounts, verification, internal notes, sign-out, closing hospitals. |
| `analytics` | Admin analytics. `analytics.repository` is the reporting read model (SQL aggregates); `analytics.service` resolves the period, caches and builds exports. |
| `support` | Contact & support: requester service, support desk service, metrics service; one repository. |
| `help` | The help centre: search, articles, feedback, admin editing and insights. |

## Conventions

- **Validation and OpenAPI come from the same zod schema.** Change a contract, run `npm run openapi:write`, then `npm run api:types` in the web and mobile apps.
- **Authorisation is opt-out.** Every route needs a signed-in user unless it says `public: true`; record-level checks live in `core/access/policies.ts` and services call them.
- **404 rather than 403** when the caller may not know a record exists.
- **Audit in controllers**, after the service succeeds, with ids and counts only. Anything touching health data passes `patientId`.
- **Atomic claims** (accepting a case, using a TOTP step, escalating a ticket) are conditional `updateMany` calls in repositories, so concurrent requests can't both win.
