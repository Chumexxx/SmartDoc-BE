import type { Request, Response } from 'express';
import type { z, ZodType } from 'zod';
import type { AuthContext } from '../middleware/auth.middleware.js';
import type { RequestMeta } from './request.model.js';

/** What a controller receives for a route, typed from the route's contract (see src/dtos). */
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

