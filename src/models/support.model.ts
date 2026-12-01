import type { Prisma, SupportStatus } from '@prisma/client';

/** A ticket with its full conversation (messages oldest first, with attachment metadata). */
export const supportMessageInclude = {
  messages: { orderBy: { createdAt: 'asc' }, include: { attachments: { select: { id: true, mimeType: true, sizeBytes: true } } } },
} as const satisfies Prisma.SupportTicketInclude;
export type TicketWithMessages = Prisma.SupportTicketGetPayload<{ include: typeof supportMessageInclude }>;

/** What a queue row needs: requester, assignee, message count and the latest message. */
export const supportQueueInclude = {
  user: { select: { id: true, firstName: true, lastName: true, email: true, role: true } },
  assignedTo: { select: { id: true, firstName: true, lastName: true } },
  _count: { select: { messages: true } },
  messages: { orderBy: { createdAt: 'desc' as const }, take: 1, select: { createdAt: true, authorType: true } },
} as const satisfies Prisma.SupportTicketInclude;
export type QueueTicket = Prisma.SupportTicketGetPayload<{ include: typeof supportQueueInclude }>;

export const OPEN_STATUSES: SupportStatus[] = ['OPEN', 'IN_PROGRESS', 'WAITING_ON_USER'];
export const isOpen = (s: SupportStatus) => OPEN_STATUSES.includes(s);

/** The support desk's queue views (tabs), each with its own count. */
export const QUEUE_VIEWS = ['mine', 'unassigned', 'open', 'urgent', 'breached', 'waiting', 'resolved', 'all'] as const;
export type QueueView = (typeof QUEUE_VIEWS)[number];
