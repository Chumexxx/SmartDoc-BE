# Contributing to the SmartDoc API

SmartDoc is test-driven. Every change starts with a test that fails, and nothing merges or deploys until every
check passes. `main` is protected: pull requests only, with the required checks green and up to date with `main`.

## The loop

1. **Write the test first** and run it. It must fail, for the reason you expect.
2. **Make it pass** with the smallest change that does.
3. **Tidy up** with the tests still green.
4. **Open a pull request.** CI runs everything below.

Fixing a bug? Write the test that reproduces it first. That test is the proof it stays fixed.

## How the tests work

Tests run with Vitest against a real Postgres test database (`TEST_DATABASE_URL`; migrations are applied before
each run by `tests/globalSetup.ts`). Most tests drive the API over HTTP with supertest, the way a client would:

```ts
const patient = await createPatient();                       // registers, verifies the email, signs in
const res = await api().post('/api/v1/encounters').set(bearer(patient.token)).send({}).expect(201);
```

- **`tests/helpers.ts`** creates real accounts through the public API: `createPatient`, `createHospital`,
  `createDoctor` (invited and verified by a hospital), `createPlatformAdmin`, `loginWithMfa`.
- **Outside services** (email, SMS, push, WhatsApp, Paystack, Spitch, LiveKit, Claude) are never called in
  tests. Each adapter records what it would have sent (`sentEmails`, `sentSms`, `sentPushes`, `sentWhatsApp`), and
  the AI uses the built-in stand-in model. `tests/adapters.test.ts` runs the adapters' live code paths against a
  fake `fetch`.
- **Use unique data**, such as `uniqueEmail()` and random suffixes. The test database is shared across runs and
  isn't wiped.
- **Concurrency**: when two requests can race, as with booking a slot, test them racing (`Promise.all`).
- **Structure is tested too.** `tests/layers.test.ts` keeps routes → controllers → services → repositories
  pointing one way, and `tests/rbac.test.ts` checks every route's access rules.
- Never commit real secrets. Test-only keys are obviously fake (`sk_test_…`, `re_test_key`).

## Commands

| Command | What it does |
|---|---|
| `npm test` | All tests (needs `TEST_DATABASE_URL`) |
| `npm run test:watch` | Re-run as you edit |
| `npm test -- --coverage` | With the coverage report (`coverage/index.html`) |
| `npm run lint` / `npm run typecheck` / `npm run build` | ESLint / TypeScript / production build |
| `npm run openapi:write` | Regenerate `openapi.json` after changing a route's contract (CI checks it is current) |

## What CI requires before merging

- **Lint, type-check and build**, including an up-to-date `openapi.json` (the website and app generate their
  API clients from it).
- **Tests**: every test passes on a fresh database, and coverage stays at or above the thresholds in
  `vitest.config.ts` (94% of lines). Raise them as coverage grows; never lower them to make a change pass.
- **End-to-end**: this pull request's API with the website's `main`, in real browsers. The workflow lives in the
  website repository and the website runs the same tests against this repository's `main`, so neither side can
  break the other.

Settings that exist only for test runs (for example `RELAX_RATE_LIMITS`) are refused in production, with a test
proving it.
