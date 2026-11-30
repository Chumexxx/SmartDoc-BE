# SmartDoc API

The backend for SmartDoc. Patients describe how they feel to an AI assistant in English, Pidgin, Yoruba, Hausa or Igbo. The assistant takes a history and triages the case using the South African Triage Scale (SATS) bands. Urgent or critical cases go to a human doctor, who continues by chat, voice note or voice/video call. Hospitals can monitor their consenting patients and their staff.

**Stack:** Node.js, Express 5, TypeScript, PostgreSQL (Prisma), Socket.IO, pg-boss (Postgres-backed jobs), Claude (Anthropic), LiveKit, Paystack.


## Quick start

```bash
cp .env.example .env              # then fill in values (see comments in the file)
npm install
npm run db:migrate                # creates tables + the append-only audit trigger
npm run dev                       # http://localhost:4000, docs at /api/v1/openapi.json
npm test                          # needs TEST_DATABASE_URL (a separate database)
```

Seed the single **super admin**. This can only be done from the server; there is no endpoint for it:

```bash
SMARTDOC_SUPERADMIN_PASSWORD='…' npm run superadmin:create -- --email owner@example.ng --first Ada --last Obi
```

The super admin then promotes existing, verified users to platform admin from the admin console (and can demote them again). Platform admins manage patients, doctors and hospitals, but they cannot create other admins, act on other admins, or suspend, reset or delete the super admin.

The app still runs if these keys are missing:

| Key | Without it |
|---|---|
| `ANTHROPIC_API_KEY` | A built-in mock assistant follows the same contract. |
| `PAYSTACK_SECRET_KEY` | A development-only "complete payment" link is used. |
| `LIVEKIT_*` | Call endpoints return 503. |
| `SMTP_*` | Emails, including sign-up codes, are printed to the console. |

## How a consultation flows

1. `POST /encounters` → the patient chats (`POST /encounters/:id/messages`, or `/attachments` for voice notes and photos).
2. Every patient message first goes through a **deterministic red-flag screen** (`src/modules/triage/redFlags.ts`). A RED match immediately:
   - shows emergency instructions (112 / nearest emergency department),
   - creates a handoff,
   - pages on-duty doctors by push and SMS.

   This happens before, and independently of, the AI.
3. Claude then gets the **whole conversation** plus the patient's profile. It returns a reply and a SATS level through structured JSON output. The more severe of the rule level and the AI level wins. RED, ORANGE and YELLOW cases are handed off automatically. If the AI is unavailable, the case goes straight to a doctor.
4. Handoffs go first to the patient's consented, preferred hospital, otherwise to the national pool of verified on-duty doctors. RED always goes to the pool. A pg-boss cron runs every minute and escalates any case that misses its response time (RED 2 min, ORANGE 10 min, YELLOW 60 min).
5. A doctor accepts it (`POST /clinical/encounters/:id/accept`), which is race-safe.
   - RED cases are never held for payment.
   - Other cases wait for the Paystack consultation fee, then open.
   - The doctor gets an AI handover note to approve or edit. They can chat, call (LiveKit), issue PDF prescriptions and book follow-ups.

## Security model

- **Access control:** each role maps to a set of permissions in `src/auth/permissions.ts`. Every route declares the permissions it needs through `defineRoute`, and authentication is required unless a route is explicitly marked `public`.
- **Record-level checks** in `src/auth/policies.ts`. A doctor sees a patient only through an encounter (assigned, or offered in their queue). A hospital sees a patient only with that patient's consent. Platform admins get no clinical access.
- **Admin routes** (`/admin/*`) need the `PLATFORM_ADMIN` or `SUPER_ADMIN` role plus MFA, and optionally an IP allowlist. The one super admin is seeded with the CLI; only the super admin can promote or demote admins.
- **MFA (TOTP)** is mandatory for doctors, hospital staff and admins. Without it, a session can only reach MFA setup.
- **Passwords and sessions:**
  - argon2id password hashes.
  - 15-minute access tokens.
  - Rotating refresh tokens; reusing an old one revokes the whole session family.
  - On web, the refresh token is an httpOnly SameSite=strict cookie.
  - 5 failed logins → 15-minute lockout.
  - One-time codes are 6 digits from a secure random source, stored hashed, with 5 attempts.
- **Encryption at rest:** AES-256-GCM on message bodies, transcripts, clinical summaries, addresses, phone numbers, insurance numbers, MFA secrets and every uploaded file.
- **Files** are never public. They are served only through 5-minute signed URLs after a policy check, and their type is checked from the file's bytes.
- **Audit log:** reads and writes of health data are logged. A database trigger blocks UPDATE, DELETE and TRUNCATE on the log. Patients can see who accessed their record (`GET /me/access-log`).
- **NDPA 2023:**
  - explicit consent is required at sign-up,
  - consent can be granted or revoked per hospital,
  - patients can export their data (`/me/export`),
  - deleting an account erases personal details (`/me/delete-account`).

## Before launch — needs people, not code

- **Clinical review** of `src/modules/ai/prompt.ts` and `src/modules/triage/redFlags.ts` by Nigerian clinicians.
- **Native-speaker review** of every Yoruba, Hausa, Igbo and Pidgin phrase and message (search for `⚠️`).
- **Speech-to-text:** voice notes are stored and played back, but not transcribed yet. Plug a provider that handles Nigerian languages into `src/modules/ai/stt.ts`.
- **Rate limiting across instances:** the limiter is in-memory. Use a shared store if you run more than one API instance.
- **Remaining `npm audit` items:** `effect`/`deepmerge-ts` come from the Prisma 6 CLI tooling, which is not used at request time; they clear when you move to Prisma 7.
- **`xlsx` (SheetJS):** the npm release has known advisories. It is only used to read hospital-uploaded staff rosters. Consider SheetJS's own distribution, or CSV-only uploads.

See [docs/DATA_MODEL.md](docs/DATA_MODEL.md) for how hospitals, doctors and patients relate and who can see what.
