import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';

const json = (message: string) => ({ error: { code: 'RATE_LIMITED', message } });

// Note: the in-memory store is per-process. When running several API instances, switch to a shared
// store (e.g. rate-limit-postgresql) so limits hold across instances.
const make = (windowMs: number, limit: number, message: string) =>
  rateLimit({
    windowMs,
    limit: env.isTest ? 10_000 : env.RELAX_RATE_LIMITS ? limit * 100 : limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: json(message),
  });

export const authLimiter = make(15 * 60_000, 40, 'Too many sign-in attempts. Try again in a few minutes.');
export const otpLimiter = make(15 * 60_000, 15, 'Too many code requests. Try again later.');
export const aiLimiter = make(60_000, 30, 'You are sending messages too quickly. Please slow down.');
export const generalLimiter = make(60_000, 300, 'Too many requests. Please slow down.');
