import type { Request } from 'express';

/** Who is acting, for the audit trail. */
export interface Actor { userId: string; role: string }

/**
 * What services need to know about the request they serve: who is acting and where from. Built once per request
 * by the route layer, so services can record the audit trail without depending on Express.
 */
export interface RequestMeta {
  actor: Actor | null;
  ip: string | null;
  userAgent: string | null;
}

export function requestMeta(req: Request): RequestMeta {
  return {
    actor: req.auth ? { userId: req.auth.userId, role: req.auth.role } : null,
    ip: req.ip ?? null,
    userAgent: req.headers['user-agent']?.slice(0, 300) ?? null,
  };
}

/** The same request, attributed to someone else (e.g. the account a sign-in attempt was for). */
export const asActor = (meta: RequestMeta, actor: { id: string; role: string } | null): RequestMeta => ({ ...meta, actor: actor ? { userId: actor.id, role: actor.role } : null });

/** Background jobs and scripts: no caller, no request. */
export const SYSTEM: RequestMeta = { actor: null, ip: null, userAgent: null };
