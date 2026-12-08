## What and why

<!-- What changes, for whom, and why. -->

## Tests

- [ ] A test was written first and failed before the change (for a bug: a test that reproduces it)
- [ ] New or changed routes have tests for who may and may not use them (roles, other people's records)
- [ ] `npm test`, `npm run lint` and `npm run typecheck` pass locally; coverage did not drop
- [ ] `npm run openapi:write` was run if a route's contract changed

## Safety

- [ ] No secrets, real passwords or patient data in code, tests or logs
- [ ] Health data stays out of logs, error reports, emails, SMS and push notifications
- [ ] Database changes come with a migration that applies cleanly to an empty database
