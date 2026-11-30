import type { Server as HttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import { z } from 'zod';
import { env } from '../config/env.js';
import { verifyAccessToken } from '../modules/auth/token.service.js';
import { MFA_REQUIRED_ROLES } from '../core/access/permissions.js';
import { canAccessEncounter, hospitalIdsWhere } from '../core/access/policies.js';
import type { AuthContext } from '../middleware/auth.middleware.js';
import { prisma } from '../core/database/prisma.js';
import { logger } from '../core/logging/logger.js';

/**
 * Rooms:
 *   user:<id>         — everything addressed to one person (notifications, incoming calls)
 *   encounter:<id>    — live chat for one consultation (joined only after a policy check)
 *   doctors:pool      — verified doctors (queue updates)
 *   hospital:<id>     — hospital staff dashboards
 *
 * Server → client events: message:new, message:read, encounter:updated, typing, queue:updated,
 * call:incoming, call:ended, notification:new
 */
let io: Server | null = null;

export function initRealtime(server: HttpServer) {
  io = new Server(server, {
    path: '/realtime',
    cors: { origin: env.CORS_ORIGINS, credentials: true },
    pingInterval: 20_000,
  });

  io.use(async (socket, next) => {
    try {
      const token = (socket.handshake.auth?.token as string | undefined) ?? '';
      const claims = verifyAccessToken(token);
      const user = await prisma.user.findUnique({ where: { id: claims.sub }, select: { status: true } });
      if (user?.status !== 'ACTIVE') return next(new Error('unauthorized'));
      if (MFA_REQUIRED_ROLES.has(claims.role) && !claims.mfa) return next(new Error('mfa_required'));
      socket.data.auth = { userId: claims.sub, role: claims.role, mfa: claims.mfa, sessionId: claims.sid } satisfies AuthContext;
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });

  io.on('connection', async (socket: Socket) => {
    const auth = socket.data.auth as AuthContext;
    await socket.join(`user:${auth.userId}`);
    if (auth.role === 'DOCTOR') {
      const doc = await prisma.doctorProfile.findUnique({ where: { userId: auth.userId } });
      if (doc?.verificationStatus === 'VERIFIED') await socket.join('doctors:pool');
    }
    if (auth.role === 'HOSPITAL' || auth.role === 'DOCTOR') {
      for (const h of await hospitalIdsWhere(auth.userId, ['ADMIN', 'DOCTOR'])) await socket.join(`hospital:${h}`);
    }

    socket.on('encounter:join', async (raw, ack?: (r: { ok: boolean }) => void) => {
      const parsed = z.object({ encounterId: z.uuid() }).safeParse(raw);
      if (!parsed.success) return ack?.({ ok: false });
      const encounter = await prisma.encounter.findUnique({ where: { id: parsed.data.encounterId } });
      if (!encounter || !(await canAccessEncounter(auth, encounter))) return ack?.({ ok: false });
      await socket.join(`encounter:${encounter.id}`);
      ack?.({ ok: true });
    });

    socket.on('encounter:leave', async (raw) => {
      const parsed = z.object({ encounterId: z.uuid() }).safeParse(raw);
      if (parsed.success) await socket.leave(`encounter:${parsed.data.encounterId}`);
    });

    socket.on('typing', (raw) => {
      const parsed = z.object({ encounterId: z.uuid(), typing: z.boolean() }).safeParse(raw);
      if (!parsed.success || !socket.rooms.has(`encounter:${parsed.data.encounterId}`)) return;
      socket.to(`encounter:${parsed.data.encounterId}`).emit('typing', { encounterId: parsed.data.encounterId, userId: auth.userId, typing: parsed.data.typing });
    });
  });

  logger.info('Realtime ready on /realtime');
  return io;
}

export function emitToEncounter(encounterId: string, event: string, payload: unknown) {
  io?.to(`encounter:${encounterId}`).emit(event, payload);
}
export function emitToUser(userId: string, event: string, payload: unknown) {
  io?.to(`user:${userId}`).emit(event, payload);
}
export function emitToDoctorPool(event: string, payload: unknown) {
  io?.to('doctors:pool').emit(event, payload);
}
export function emitToHospital(hospitalId: string, event: string, payload: unknown) {
  io?.to(`hospital:${hospitalId}`).emit(event, payload);
}
export const closeRealtime = async () => {
  await io?.close();
  io = null;
};
