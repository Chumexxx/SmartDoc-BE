import type { NextFunction, Request, Response } from 'express';
import type { Role } from '@prisma/client';
import { verifyAccessToken } from '../modules/auth/token.service.js';
import { hasPermission, MFA_REQUIRED_ROLES, type Permission } from '../core/access/permissions.js';
import { forbidden, unauthorized, AppError } from '../core/errors/app-error.js';
import { prisma } from '../core/database/prisma.js';
import { env } from '../config/env.js';

export interface AuthContext {
  userId: string;
  role: Role;
  mfa: boolean;
  sessionId: string;
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: AuthContext;
  }
}

export function readBearer(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  return header.slice(7).trim() || null;
}

/**
 * Verifies the access token and re-checks the user is still active (so suspending a user takes
 * effect immediately rather than after the token expires).
 */
export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  const token = readBearer(req);
  if (!token) return next(unauthorized());
  const claims = verifyAccessToken(token);
  const user = await prisma.user.findUnique({ where: { id: claims.sub }, select: { status: true, role: true } });
  if (!user || user.status !== 'ACTIVE' || user.role !== claims.role) return next(unauthorized('Session is no longer valid'));
  req.auth = { userId: claims.sub, role: claims.role, mfa: claims.mfa, sessionId: claims.sid };
  next();
}

export function requireAuth(req: Request): AuthContext {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

/** Staff and admins must have completed MFA in this session before touching anything sensitive. */
export function enforceMfa(auth: AuthContext) {
  if (MFA_REQUIRED_ROLES.has(auth.role) && !auth.mfa) {
    throw new AppError(403, 'MFA_REQUIRED', 'Set up and verify two-factor authentication to continue');
  }
}

export function enforcePermissions(auth: AuthContext, permissions: Permission[]) {
  for (const p of permissions) if (!hasPermission(auth.role, p)) throw forbidden();
}

export function enforceAdminIp(req: Request) {
  if (env.ADMIN_IP_ALLOWLIST.length && !env.ADMIN_IP_ALLOWLIST.includes(req.ip ?? '')) throw forbidden();
}
