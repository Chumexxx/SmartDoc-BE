import type { Prisma, SupportAuthor, SupportCategory, SupportStatus } from '@prisma/client';
import { prisma } from '../database/prisma.js';
import { supportMessageInclude, supportQueueInclude } from '../models/support.model.js';

const OPEN: SupportStatus[] = ['OPEN', 'IN_PROGRESS', 'WAITING_ON_USER'];

/** Data access for support tickets, their messages, internal notes, saved replies and the people involved. */
export const supportRepository = {
  // Tickets
  referenceTaken: async (reference: string) => !!(await prisma.supportTicket.findUnique({ where: { reference }, select: { id: true } })),
  create: (data: Prisma.SupportTicketUncheckedCreateInput) => prisma.supportTicket.create({ data }),
  findById: (id: string) => prisma.supportTicket.findUnique({ where: { id } }),
  findByReference: (reference: string) => prisma.supportTicket.findUnique({ where: { reference } }),
  findWithMessages: (id: string) => prisma.supportTicket.findUnique({ where: { id }, include: supportMessageInclude }),
  update: (id: string, data: Prisma.SupportTicketUpdateInput) => prisma.supportTicket.update({ where: { id }, data }),
  referenceOf: (id: string) => prisma.supportTicket.findUnique({ where: { id }, select: { id: true, reference: true } }),

  /** The requester's own tickets, with the latest message (for list badges). */
  listForUser: (userId: string, status: 'open' | 'closed' | 'all') =>
    prisma.supportTicket.findMany({
      where: { userId, ...(status === 'open' ? { status: { in: OPEN } } : status === 'closed' ? { status: { in: ['RESOLVED', 'CLOSED'] } } : {}) },
      orderBy: { updatedAt: 'desc' },
      take: 100,
      include: { messages: { orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true, authorType: true } }, _count: { select: { messages: true } } },
    }),

  // Messages & attachments
  addMessage: (ticketId: string, authorType: SupportAuthor, authorId: string | null, bodyEnc: string) => prisma.supportMessage.create({ data: { ticketId, authorType, authorId, bodyEnc } }),
  /** Attach files the author uploaded and that aren't attached to anything yet. Returns how many were claimed. */
  claimAttachments: async (ownerId: string, ids: string[], messageId: string) =>
    (await prisma.attachment.updateMany({ where: { id: { in: ids }, ownerId, encounterId: null, hospitalId: null, supportMessageId: null }, data: { supportMessageId: messageId } })).count,
  createUpload: (data: { ownerId: string; storageKey: string; mimeType: string; sizeBytes: number }) => prisma.attachment.create({ data }),
  messagesFor: (ticketId: string) => prisma.supportMessage.findMany({ where: { ticketId }, orderBy: { createdAt: 'asc' }, include: { attachments: { select: { id: true, mimeType: true, sizeBytes: true } } } }),

  // People and linked records
  user: (id: string) => prisma.user.findUnique({ where: { id } }),
  userOrThrow: (id: string) => prisma.user.findUniqueOrThrow({ where: { id } }),
  firstNames: (ids: string[]) => prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true } }),
  fullNames: (ids: string[]) => prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } }),
  activeAdminIds: async () => (await prisma.user.findMany({ where: { role: { in: ['ADMIN', 'SUPER_ADMIN'] }, status: 'ACTIVE' }, select: { id: true } })).map((u) => u.id),
  activeAgents: () => prisma.user.findMany({ where: { role: { in: ['ADMIN', 'SUPER_ADMIN'] }, status: 'ACTIVE' }, select: { id: true, firstName: true, lastName: true, role: true } }),
  firstActiveHospital: (userId: string) => prisma.hospitalMembership.findFirst({ where: { userId, active: true }, select: { hospitalId: true } }),
  encounterParties: (id: string) => prisma.encounter.findUnique({ where: { id }, select: { patientId: true, doctorId: true } }),
  paymentOwner: (id: string) => prisma.payment.findUnique({ where: { id }, select: { userId: true } }),
  encounterReference: (id: string) =>
    prisma.encounter.findUnique({
      where: { id },
      select: { id: true, title: true, status: true, createdAt: true, triageLevel: true, hospital: { select: { name: true } }, doctor: { select: { firstName: true, lastName: true } } },
    }),
  paymentReference: (id: string) => prisma.payment.findUnique({ where: { id }, select: { id: true, amountKobo: true, status: true, reference: true, paidAt: true, createdAt: true } }),
  recentContextFor: (userId: string) =>
    Promise.all([
      prisma.encounter.findMany({ where: { OR: [{ patientId: userId }, { doctorId: userId }] }, orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, title: true, status: true, createdAt: true } }),
      prisma.payment.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, amountKobo: true, status: true, reference: true, createdAt: true } }),
    ]),
  requesterAccount: (userId: string, exceptTicketId: string) =>
    prisma.user.findUnique({
      where: { id: userId },
      include: { memberships: { where: { active: true }, include: { hospital: { select: { name: true } } } }, supportTickets: { where: { id: { not: exceptTicketId } }, orderBy: { createdAt: 'desc' }, take: 5 } },
    }),
  ticketHistory: (ticketId: string) => prisma.auditLog.findMany({ where: { resourceType: 'support_ticket', resourceId: ticketId }, orderBy: { createdAt: 'asc' }, take: 100 }),

  // The desk
  queue: (where: Prisma.SupportTicketWhereInput, orderBy: Prisma.SupportTicketOrderByWithRelationInput[], skip: number, take: number) =>
    prisma.supportTicket.findMany({ where, include: supportQueueInclude, orderBy, skip, take }),
  count: (where: Prisma.SupportTicketWhereInput) => prisma.supportTicket.count({ where }),
  findForDesk: (id: string) =>
    prisma.supportTicket.findUniqueOrThrow({ where: { id }, include: { ...supportQueueInclude, notes: { orderBy: { createdAt: 'asc' }, include: { author: { select: { firstName: true, lastName: true } } } } } }),
  findMany: (ids: string[]) => prisma.supportTicket.findMany({ where: { id: { in: ids } } }),
  addNote: (ticketId: string, authorId: string, body: string) => prisma.supportNote.create({ data: { ticketId, authorId, body } }),
  openLoadByAgent: (agentIds: string[]) => prisma.supportTicket.groupBy({ by: ['assignedToId'], where: { status: { in: OPEN }, assignedToId: { in: agentIds } }, _count: true }),

  /** Move a duplicate's messages and notes into the survivor, close the duplicate, and note the merge. */
  merge: (dup: { id: string; reference: string; resolvedAt: Date | null }, intoId: string, staffId: string) =>
    prisma.$transaction([
      prisma.supportMessage.updateMany({ where: { ticketId: dup.id }, data: { ticketId: intoId } }),
      prisma.supportNote.updateMany({ where: { ticketId: dup.id }, data: { ticketId: intoId } }),
      prisma.supportTicket.update({ where: { id: dup.id }, data: { status: 'CLOSED', closedAt: new Date(), resolvedAt: dup.resolvedAt ?? new Date(), mergedIntoId: intoId } }),
      prisma.supportNote.create({ data: { ticketId: intoId, authorId: staffId, body: `Merged ${dup.reference} into this ticket.` } }),
    ]),

  // Saved replies
  cannedReplies: (filter: { category?: SupportCategory; q?: string }) =>
    prisma.supportCannedReply.findMany({
      where: {
        deletedAt: null,
        ...(filter.category ? { OR: [{ category: filter.category }, { category: null }] } : {}),
        ...(filter.q ? { OR: [{ title: { contains: filter.q, mode: 'insensitive' } }, { body: { contains: filter.q, mode: 'insensitive' } }] } : {}),
      },
      include: { createdBy: { select: { firstName: true, lastName: true } } },
      orderBy: [{ useCount: 'desc' }, { title: 'asc' }],
    }),
  createCanned: (data: { title: string; body: string; category: SupportCategory | null; createdById: string }) =>
    prisma.supportCannedReply.create({ data, include: { createdBy: { select: { firstName: true, lastName: true } } } }),
  updateCanned: (id: string, data: Prisma.SupportCannedReplyUpdateInput) => prisma.supportCannedReply.update({ where: { id }, data, include: { createdBy: { select: { firstName: true, lastName: true } } } }),
  deleteCanned: (id: string) => prisma.supportCannedReply.updateMany({ where: { id }, data: { deletedAt: new Date() } }),
  liveCanned: (id: string) => prisma.supportCannedReply.findFirst({ where: { id, deletedAt: null } }),
  countCannedUse: (id: string) => prisma.supportCannedReply.updateMany({ where: { id }, data: { useCount: { increment: 1 } } }),
  ticketWithRequester: (id: string) => prisma.supportTicket.findUnique({ where: { id }, include: { user: { select: { firstName: true } } } }),

  // Timed jobs
  openUnescalated: () => prisma.supportTicket.findMany({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] }, escalatedAt: null, mergedIntoId: null }, take: 500 }),
  /** Escalate once: only succeeds for the first caller. */
  claimEscalation: async (id: string, at: Date, reason: string) => (await prisma.supportTicket.updateMany({ where: { id, escalatedAt: null }, data: { escalatedAt: at, escalationReason: reason } })).count === 1,
  waitingSince: (before: Date) => prisma.supportTicket.findMany({ where: { status: 'WAITING_ON_USER', lastStaffMessageAt: { lt: before } }, take: 500 }),
  closeResolvedBefore: (before: Date, at: Date) => prisma.supportTicket.updateMany({ where: { status: 'RESOLVED', resolvedAt: { lt: before } }, data: { status: 'CLOSED', closedAt: at } }),
};
