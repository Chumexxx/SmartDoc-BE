import type { Request } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { logger } from '../../lib/logger.js';

export interface AuditEntry {
  action: string;
  resourceType: string;
  resourceId?: string | null;
  patientId?: string | null;
  metadata?: Prisma.InputJsonValue;
}

/**
 * Append-only access log. Writes are awaited so that a request touching health data cannot succeed
 * without leaving a trail. (A DB trigger blocks UPDATE/DELETE on the table.)
 */
export async function audit(req: Request | null, entry: AuditEntry, actor?: { userId: string; role: string } | null) {
  const a = actor ?? req?.auth ?? null;
  try {
    await prisma.auditLog.create({
      data: {
        actorId: a?.userId ?? null,
        actorRole: (a?.role as never) ?? null,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId ?? null,
        patientId: entry.patientId ?? null,
        ip: req?.ip ?? null,
        userAgent: req?.headers['user-agent']?.slice(0, 300) ?? null,
        metadata: entry.metadata,
      },
    });
  } catch (err) {
    logger.error({ err, action: entry.action }, 'Failed to write audit log');
    throw err;
  }
}
