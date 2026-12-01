import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z, type ZodType } from 'zod';
import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import type { Permission } from '../security/permissions.js';
import {
  authenticate,
  enforceAdminIp,
  enforceMfa,
  enforcePermissions,
  requireAuth,
  type AuthContext,
} from '../middleware/auth.middleware.js';
import { requestMeta, type RequestMeta } from '../models/request.model.js';

export const registry = new OpenAPIRegistry();
registry.registerComponent('securitySchemes', 'bearer', { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' });

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type AnyObject = z.ZodObject<z.ZodRawShape>;

type Infer<T> = T extends ZodType ? z.output<T> : undefined;

/**
 * A route's contract: the zod schemas for what it accepts and returns. DTO files export contracts; routes spread them
 * into defineRoute, and controllers type their arguments and results from them with CtxOf / ResOf.
 */
export interface Contract {
  params?: AnyObject;
  query?: AnyObject;
  body?: ZodType;
  response?: ZodType;
}
type Pick_<C, K extends string> = C extends { [k in K]: infer T } ? T : undefined;
/** Handler context for a signed-in route with this contract. */
export type CtxOf<C, A = AuthContext> = HandlerContext<Pick_<C, 'params'>, Pick_<C, 'query'>, Pick_<C, 'body'>, A>;
/** Handler context for a public route (the caller may be anonymous). */
export type PublicCtxOf<C> = CtxOf<C, AuthContext | undefined>;
/** What a handler for this contract returns. */
export type ResOf<C> = Pick_<C, 'response'> extends ZodType ? z.input<Pick_<C, 'response'>> : unknown;

export interface HandlerContext<P, Q, B, A> {
  params: Infer<P>;
  query: Infer<Q>;
  body: Infer<B>;
  auth: A;
  /** Who is calling and from where, for services to record in the audit trail. */
  meta: RequestMeta;
  req: Request;
  res: Response;
}

interface RouteDef<P extends AnyObject | undefined, Q extends AnyObject | undefined, B extends ZodType | undefined, R extends ZodType | undefined, Pub extends boolean> {
  method: Method;
  path: string;
  summary: string;
  tags: string[];
  /** Public routes skip authentication entirely. Default: false (auth required). */
  public?: Pub;
  /** Every listed permission must be held by the caller's role. */
  permissions?: Permission[];
  /** Allow MFA-required roles to call this before completing MFA (e.g. MFA setup, sign out). */
  allowWithoutMfa?: boolean;
  /** Platform-admin routes additionally honour ADMIN_IP_ALLOWLIST. */
  admin?: boolean;
  params?: P;
  query?: Q;
  body?: B;
  /** Body is multipart/form-data handled by `middleware` (e.g. multer) — documented, not parsed by zod. */
  multipart?: boolean;
  response?: R;
  status?: number;
  middleware?: RequestHandler[];
  handler: (
    ctx: HandlerContext<P, Q, B, Pub extends true ? AuthContext | undefined : AuthContext>,
  ) => Promise<R extends ZodType ? z.input<R> : unknown> | (R extends ZodType ? z.input<R> : unknown);
}

const toOpenApiPath = (p: string) => p.replace(/:([A-Za-z0-9_]+)/g, '{$1}');

/**
 * Declares an Express route and its OpenAPI documentation in one place, so the published spec
 * (and the typed web/mobile clients generated from it) can never drift from what the server does.
 * Authorisation is opt-out (`public: true`), never opt-in.
 */
export function defineRoute<
  P extends AnyObject | undefined = undefined,
  Q extends AnyObject | undefined = undefined,
  B extends ZodType | undefined = undefined,
  R extends ZodType | undefined = undefined,
  Pub extends boolean = false,
>(router: Router, mountPath: string, def: RouteDef<P, Q, B, R, Pub>) {
  const isPublic = def.public === true;

  registry.registerPath({
    method: def.method,
    path: toOpenApiPath(`/api/v1${mountPath}${def.path}`),
    summary: def.summary,
    tags: def.tags,
    security: isPublic ? [] : [{ bearer: [] }],
    request: {
      ...(def.params ? { params: def.params } : {}),
      ...(def.query ? { query: def.query } : {}),
      ...(def.body
        ? { body: { content: { [def.multipart ? 'multipart/form-data' : 'application/json']: { schema: def.body } } } }
        : {}),
    },
    responses: {
      [def.status ?? 200]: def.response
        ? { description: 'Success', content: { 'application/json': { schema: def.response } } }
        : { description: 'Success' },
      400: { description: 'Validation error' },
      ...(isPublic ? {} : { 401: { description: 'Not signed in' }, 403: { description: 'Not allowed' } }),
    },
  });

  const guards: RequestHandler[] = [];
  if (!isPublic) {
    guards.push(authenticate);
    guards.push((req, _res, next) => {
      const auth = requireAuth(req);
      if (def.admin) enforceAdminIp(req);
      if (!def.allowWithoutMfa) enforceMfa(auth);
      if (def.permissions?.length) enforcePermissions(auth, def.permissions);
      next();
    });
  }

  router[def.method](def.path, ...guards, ...(def.middleware ?? []), async (req, res) => {
    const ctx = {
      params: def.params ? def.params.parse(req.params) : undefined,
      query: def.query ? def.query.parse(req.query) : undefined,
      body: def.body ? def.body.parse(req.body ?? {}) : undefined,
      auth: req.auth,
      meta: requestMeta(req),
      req,
      res,
    } as HandlerContext<P, Q, B, Pub extends true ? AuthContext | undefined : AuthContext>;
    const result = await def.handler(ctx);
    if (res.headersSent) return;
    if (result === undefined) {
      res.status(def.status ?? 204).end();
      return;
    }
    res.status(def.status ?? 200).json(result);
  });
}

export const idParam = z.object({ id: z.uuid() });

export const pageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const paginate = (q: { page: number; pageSize: number }) => ({ skip: (q.page - 1) * q.pageSize, take: q.pageSize });

export const okResponse = z.object({ ok: z.literal(true) });
