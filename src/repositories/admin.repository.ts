import type { Prisma, Role, UserStatus } from '@prisma/client';
import { prisma } from '../database/prisma.js';

/** Data access for the platform admin console (accounts, verification, notes). No clinical content. */
export const adminRepository = {
  async stats() {
    const since = new Date(Date.now() - 86400_000);
    const [byRole, verified, pending, docs, enc, open, overdue] = await Promise.all([
      prisma.user.groupBy({ by: ['role'], _count: true, where: { status: { not: 'DEACTIVATED' } } }),
      prisma.hospital.count({ where: { verificationStatus: 'VERIFIED' } }),
      prisma.hospital.count({ where: { verificationStatus: 'PENDING' } }),
      prisma.doctorProfile.count({ where: { verificationStatus: 'PENDING' } }),
      prisma.encounter.count({ where: { createdAt: { gte: since } } }),
      prisma.handoff.count({ where: { status: { in: ['PENDING', 'ESCALATED'] } } }),
      prisma.handoff.count({ where: { status: { in: ['PENDING', 'ESCALATED'] }, slaDeadline: { lt: new Date() } } }),
    ]);
    return { byRole, verified, pending, docs, enc, open, overdue };
  },

  searchUsers: (q: { page: number; pageSize: number; q?: string; role?: Role; status?: UserStatus }) => {
    const where: Prisma.UserWhereInput = {
      ...(q.role ? { role: q.role } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.q ? { OR: [{ email: { contains: q.q, mode: 'insensitive' } }, { firstName: { contains: q.q, mode: 'insensitive' } }, { lastName: { contains: q.q, mode: 'insensitive' } }] } : {}),
    };
    return Promise.all([prisma.user.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }), prisma.user.count({ where })]);
  },
  findUser: (id: string) => prisma.user.findUnique({ where: { id } }),
  setStatus: (id: string, status: 'ACTIVE' | 'SUSPENDED') => prisma.user.update({ where: { id }, data: { status } }),
  takeOffDuty: (userId: string) => prisma.doctorProfile.updateMany({ where: { userId }, data: { onDuty: false } }),
  promote: (id: string, fromRole: Role) =>
    prisma.$transaction([
      prisma.user.update({ where: { id }, data: { role: 'ADMIN', roleBeforeAdmin: fromRole } }),
      prisma.doctorProfile.updateMany({ where: { userId: id }, data: { onDuty: false } }),
    ]),
  demote: (id: string, toRole: Role) => prisma.user.update({ where: { id }, data: { role: toRole, roleBeforeAdmin: null } }),

  userDetail: (id: string) => prisma.user.findUnique({ where: { id }, include: { doctorProfile: true, memberships: { include: { hospital: { select: { name: true } } } } } }),
  userActivity: (id: string) => {
    const now = new Date();
    return Promise.all([
      prisma.encounter.count({ where: { patientId: id } }),
      prisma.encounter.count({ where: { doctorId: id } }),
      prisma.prescription.count({ where: { doctorId: id } }),
      prisma.payment.count({ where: { userId: id } }),
      prisma.refreshToken.findMany({ where: { userId: id, revokedAt: null, expiresAt: { gt: now } }, orderBy: { createdAt: 'desc' }, take: 20 }),
      prisma.auditLog.findMany({ where: { actorId: id }, orderBy: { createdAt: 'desc' }, take: 25, select: { id: true, action: true, resourceType: true, ip: true, createdAt: true } }),
      prisma.adminNote.findMany({ where: { targetUserId: id }, orderBy: { createdAt: 'desc' }, take: 100, include: { author: { select: { firstName: true, lastName: true } } } }),
    ]);
  },
  addNote: (targetUserId: string, authorId: string, body: string) => prisma.adminNote.create({ data: { targetUserId, authorId, body }, include: { author: { select: { firstName: true, lastName: true } } } }),
  liveSessions: (userId: string) => prisma.refreshToken.count({ where: { userId, revokedAt: null, expiresAt: { gt: new Date() } } }),

  hospitalsByStatus: (status: 'PENDING' | 'VERIFIED' | 'REJECTED', page: { page: number; pageSize: number }) =>
    prisma.hospital.findMany({ where: { verificationStatus: status, closedAt: null }, include: { documents: { select: { id: true } }, registryEntry: true }, orderBy: { createdAt: 'asc' }, skip: (page.page - 1) * page.pageSize, take: page.pageSize }),
  hospitalWithAdmins: (id: string) => prisma.hospital.findUnique({ where: { id }, include: { memberships: { where: { role: 'ADMIN' }, include: { user: true } } } }),
  setHospitalVerification: (id: string, decision: 'VERIFIED' | 'REJECTED') => prisma.hospital.update({ where: { id }, data: { verificationStatus: decision, verifiedAt: decision === 'VERIFIED' ? new Date() : null } }),

  pendingDoctors: () =>
    prisma.doctorProfile.findMany({ where: { verificationStatus: 'PENDING' }, include: { user: { include: { memberships: { include: { hospital: { select: { name: true } } } } } } }, take: 200 }),
  setDoctorVerification: (userId: string, decision: 'VERIFIED' | 'REJECTED', verifiedById: string) =>
    prisma.doctorProfile.updateMany({
      where: { userId },
      data: { verificationStatus: decision, verifiedAt: decision === 'VERIFIED' ? new Date() : null, verifiedById, ...(decision === 'REJECTED' ? { onDuty: false } : {}) },
    }),
};
