# SmartDoc API: architecture

The code is organised **by layer**: each folder under `src/` holds one kind of code for every feature. A request
always travels in the same direction:

```
HTTP request
  → routes/        which URL, who may call it, request/response schemas  (a table, no logic)
  → controllers/   unpack the request, call one service method            (one line per endpoint)
  → services/      business rules, audit trail, mapping to response DTOs
  → repositories/  every database read and write (Prisma)
  → database/      the Prisma client
```

Nothing skips a layer: controllers never touch repositories or Prisma, services never touch Express, and only
repositories import the Prisma client (plus server start-up and the `scripts/`).

## Folders

| Folder | What lives there |
| --- | --- |
| `routes/` | One `<feature>.routes.ts` per area: a list of `defineRoute({...})` entries (method, path, permissions, contract, summary, handler). `index.ts` mounts them all under `/api/v1`. `define-route.ts` wires validation, auth guards and OpenAPI docs. |
| `controllers/` | One object per area. Each endpoint is a single call into a service: it passes the caller (`auth`), request info for the audit trail (`meta`) and the validated `params` / `query` / `body`. The only HTTP work left here is response mechanics: the refresh-token cookie, streaming a PDF or file, sending a CSV. |
| `services/` | The application. Business rules, authorisation checks that need data, audit entries, emails and notifications, and turning rows into response DTOs. Services receive plain values and a `RequestMeta`, never `req` / `res`. |
| `repositories/` | Database access, one per area. The only place queries are written. `analytics.repository.ts` is the reporting read model (aggregations in SQL). |
| `dtos/` | Zod contracts for every route (`params`, `query`, `body`, `response`), plus mappers from database rows to response shapes. The OpenAPI document and the web/mobile clients are generated from these. |
| `models/` | Domain types and constants shared across layers: triage levels and SLAs, support statuses, request context (`RequestMeta`), contract helper types. |
| `rules/` | Pure business rules with no I/O: red-flag screening of patient messages, support priority/redaction rules. Easy to unit-test. |
| `middleware/` | Express middleware: authentication and permission guards, rate limits. |
| `errors/` | `AppError` and helpers (`notFound`, `forbidden`, …) and the error handler that turns them into JSON responses. |
| `security/` | Roles and permissions, record-level access policies, encryption and hashing. |
| `integrations/` | Outside services behind small interfaces: email, SMS, push, LiveKit, Paystack, the LLM and speech-to-text clients, file storage. Each has a development fallback so the API runs without keys. |
| `config/` | Environment (`env.ts`), support desk settings, AI prompts. |
| `database/` | The Prisma client and seed content. |
| `jobs/` | Background jobs (pg-boss): handoff escalation, support escalation and tidy-up. |
| `realtime/` | Socket.IO: live messages, typing, calls. |
| `utils/` | Small helpers: logger, CSV, date ranges and metrics for analytics, HTTP response helpers. |
| `scripts/` | Command-line tools: seed demo data, create the super admin, write the OpenAPI file. |

## The audit trail

Every action that touches health data or changes an account is recorded. The route layer builds a `RequestMeta`
(who is calling, IP, user agent) once per request; services pass it to `audit()` when they do something worth
recording. Because the service does the recording, the same action is audited whichever route, job or script calls it.

## Conventions

- **Validation is declared, not written.** Inputs are parsed by the route's zod contract before the controller runs;
  services can trust their arguments' shapes.
- **Return types are enforced.** `defineRoute` checks that each handler returns exactly the route's response schema.
- **Errors are thrown, not returned.** Services throw `AppError`s; the error handler formats them. Unknown errors become
  a generic 500 and are logged without patient data.
- **Explicit response fields.** Mappers list the fields they return, so secrets (password hashes, token hashes,
  encrypted columns) can't leak by spreading a row.
- **Names.** Files are `<feature>.<layer>.ts` (`hospitals.service.ts`, `hospitals.repository.ts`, …).
