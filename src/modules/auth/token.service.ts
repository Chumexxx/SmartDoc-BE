import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import type { Role } from '@prisma/client';
import { env } from '../../config/env.js';
import { prisma } from '../../core/database/prisma.js';
import { randomToken, sha256 } from '../../core/security/crypto.js';
import { unauthorized } from '../../core/errors/app-error.js';

export const ACCESS_TTL_SECONDS = 15 * 60;
export const REFRESH_TTL_DAYS = 30;

export interface AccessClaims {
  sub: string;
  role: Role;
  /** true when this session completed MFA (or the role doesn't need it) */
  mfa: boolean;
  sid: string; // refresh-token family id
}

export function signAccessToken(claims: AccessClaims): string {
  return jwt.sign(claims, env.JWT_ACCESS_SECRET, {
    expiresIn: ACCESS_TTL_SECONDS,
    issuer: 'smartdoc-api',
    audience: 'smartdoc',
  });
}

export function verifyAccessToken(token: string): AccessClaims {
  try {
    const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, {
      issuer: 'smartdoc-api',
      audience: 'smartdoc',
      algorithms: ['HS256'],
    });
    if (typeof decoded === 'string') throw new Error('bad token');
    return decoded as unknown as AccessClaims;
  } catch {
    throw unauthorized('Invalid or expired token');
  }
}

/** Purpose-bound short tokens, e.g. the "password OK, now enter your MFA code" step. */
export function signPurposeToken(sub: string, purpose: string, ttlSeconds: number) {
  return jwt.sign({ sub, purpose }, env.JWT_ACCESS_SECRET, { expiresIn: ttlSeconds, audience: `smartdoc:${purpose}` });
}

export function verifyPurposeToken(token: string, purpose: string): string {
  try {
    const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, { audience: `smartdoc:${purpose}`, algorithms: ['HS256'] });
    if (typeof decoded === 'string' || !decoded.sub) throw new Error('bad');
    return decoded.sub;
  } catch {
    throw unauthorized('This step has expired. Please sign in again.');
  }
}

export interface SessionMeta {
  userAgent?: string | undefined;
  ip?: string | undefined;
}

export interface IssuedSession {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export async function issueSession(
  user: { id: string; role: Role },
  mfaVerified: boolean,
  meta: SessionMeta,
  familyId: string = randomUUID(),
): Promise<IssuedSession> {
  const refreshToken = randomToken(48);
  await prisma.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash: sha256(refreshToken),
      familyId,
      mfaVerified,
      userAgent: meta.userAgent?.slice(0, 300),
      ip: meta.ip,
      expiresAt: new Date(Date.now() + REFRESH_TTL_DAYS * 86400_000),
    },
  });
  return {
    accessToken: signAccessToken({ sub: user.id, role: user.role, mfa: mfaVerified, sid: familyId }),
    refreshToken,
    expiresIn: ACCESS_TTL_SECONDS,
  };
}

/**
 * Rotate a refresh token. If a token that was already rotated is presented again, someone has a
 * copy of it: revoke the entire family (all devices from that login) and refuse.
 */
export async function rotateRefreshToken(presented: string, meta: SessionMeta): Promise<IssuedSession> {
  const existing = await prisma.refreshToken.findUnique({
    where: { tokenHash: sha256(presented) },
    include: { user: { select: { id: true, role: true, status: true } } },
  });
  if (!existing) throw unauthorized('Session expired. Please sign in again.');

  if (existing.revokedAt) {
    await revokeFamily(existing.familyId);
    throw unauthorized('Session expired. Please sign in again.');
  }
  if (existing.expiresAt < new Date() || existing.user.status !== 'ACTIVE') {
    throw unauthorized('Session expired. Please sign in again.');
  }

  const next = await issueSession(existing.user, existing.mfaVerified, meta, existing.familyId);
  const nextRow = await prisma.refreshToken.findUniqueOrThrow({ where: { tokenHash: sha256(next.refreshToken) } });
  await prisma.refreshToken.update({
    where: { id: existing.id },
    data: { revokedAt: new Date(), replacedBy: nextRow.id },
  });
  return next;
}

export async function revokeFamily(familyId: string) {
  await prisma.refreshToken.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: new Date() } });
}

export async function revokeAllForUser(userId: string) {
  await prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
}
