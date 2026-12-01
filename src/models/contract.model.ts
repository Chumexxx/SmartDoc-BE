import type { z } from 'zod';

/** The validated request body / query / params of a route contract (from src/dtos), for service signatures. */
export type BodyOf<C> = C extends { body: z.ZodType } ? z.output<C['body']> : never;
export type QueryOf<C> = C extends { query: z.ZodType } ? z.output<C['query']> : never;
export type ParamsOf<C> = C extends { params: z.ZodType } ? z.output<C['params']> : never;
