import * as Sentry from '@sentry/node';
import { env } from '../config/env.js';

/**
 * Error reporting to Sentry, for production (and staging). Off unless SENTRY_DSN is set; tests never report.
 *
 * Health data must never leave our servers, so events are scrubbed before sending:
 *  - no request bodies, cookies, query strings (signed file links carry signatures) or auth / support-token headers;
 *  - the user is identified by id and role only (no email, name or IP);
 *  - only unexpected errors are reported. Expected outcomes (validation, 4xx) are not.
 */
let enabled = false;

const SECRET_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'x-support-token', 'x-paystack-signature']);

type SentryEvent = Sentry.ErrorEvent;
type SentryBreadcrumb = Sentry.Breadcrumb;

/** Strips anything that could identify a patient or grant access before an event leaves the server. */
export function scrubEvent(event: SentryEvent): SentryEvent {
  if (event.request) {
    delete event.request.data;
    delete event.request.cookies;
    delete event.request.query_string;
    if (event.request.url) event.request.url = event.request.url.split('?')[0];
    if (event.request.headers) {
      for (const h of Object.keys(event.request.headers)) if (SECRET_HEADERS.has(h.toLowerCase())) delete event.request.headers[h];
    }
  }
  if (event.user) event.user = { id: event.user.id, ...(event.user.role ? { role: event.user.role } : {}) };
  return event;
}

/** HTTP breadcrumbs can contain signed URLs; keep the path only. */
export function scrubBreadcrumb(crumb: SentryBreadcrumb): SentryBreadcrumb {
  if (crumb.data && typeof crumb.data.url === 'string') crumb.data.url = crumb.data.url.split('?')[0];
  return crumb;
}

export function initSentry() {
  if (!env.SENTRY_DSN || env.isTest) return;
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV,
    release: env.RELEASE,
    // Collect as little as possible: stack frame variables, query values and AI prompts could all hold patient data.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: { allow: ['content-type', 'user-agent', 'x-request-id'] }, response: false },
      httpBodies: [],
      urlQueryParams: false,
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE,
    beforeSend: scrubEvent,
    beforeBreadcrumb: scrubBreadcrumb,
  });
  enabled = true;
}

export interface ErrorContext {
  requestId?: string;
  method?: string;
  path?: string;
  user?: { id: string; role: string } | null;
  job?: string;
  extra?: Record<string, unknown>;
}

/** Report an unexpected error with non-identifying context. Safe to call when Sentry is off. */
export function reportError(err: unknown, ctx: ErrorContext = {}) {
  if (!enabled) return;
  Sentry.withScope((scope) => {
    if (ctx.requestId) scope.setTag('request_id', ctx.requestId);
    if (ctx.job) scope.setTag('job', ctx.job);
    if (ctx.method && ctx.path) scope.setTransactionName(`${ctx.method} ${ctx.path}`);
    if (ctx.user) scope.setUser({ id: ctx.user.id, role: ctx.user.role });
    if (ctx.extra) scope.setExtras(ctx.extra);
    Sentry.captureException(err);
  });
}

/** Give queued events a moment to send before the process exits. */
export const flushErrors = (timeoutMs = 2000) => (enabled ? Sentry.flush(timeoutMs) : Promise.resolve(true));
