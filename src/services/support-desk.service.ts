import type { Prisma, SupportCategory, SupportPriority, SupportStatus, SupportTicket } from '@prisma/client';
import { badRequest, conflict, notFound } from '../errors/app-error.js';
import { decrypt } from '../security/crypto.js';
import { notify } from './notifications.service.js';
import { SUPPORT_CATEGORIES } from '../config/support.config.js';
import { renderTemplate } from '../rules/support.rules.js';
import { supportRepository as repo } from '../repositories/support.repository.js';
import { isOpen, OPEN_STATUSES, type QueueTicket } from '../models/support.model.js';
import { addSupportMessage, staffSla, supportContextFor, systemNote, tellRequester } from './support.service.js';
import type { RequestMeta } from '../models/request.model.js';
import type { BodyOf } from '../models/contract.model.js';
import { toCannedDto, type deskBulk, type deskReply, type deskUpdate } from '../dtos/support.dto.js';
import { audit } from './audit.service.js';

export const QUEUE_VIEWS = ['mine', 'unassigned', 'open', 'urgent', 'breached', 'waiting', 'resolved', 'all'] as const;
export type QueueView = (typeof QUEUE_VIEWS)[number];
const PRIORITY_RANK = { URGENT: 0, HIGH: 1, NORMAL: 2, LOW: 3 } as const;
const SLA_RANK = { breached: 0, due_soon: 1, ok: 2, paused: 3, done: 4 } as const;

function viewFilter(view: QueueView, me: string): Prisma.SupportTicketWhereInput {
  switch (view) {
    case 'mine': return { assignedToId: me, status: { in: OPEN_STATUSES } };
    case 'unassigned': return { assignedToId: null, status: { in: ['OPEN', 'IN_PROGRESS'] } };
    case 'open': return { status: { in: OPEN_STATUSES } };
    case 'urgent': return { priority: { in: ['URGENT', 'HIGH'] }, status: { in: ['OPEN', 'IN_PROGRESS'] } };
    case 'breached': return { escalatedAt: { not: null }, status: { in: ['OPEN', 'IN_PROGRESS'] } };
    case 'waiting': return { status: 'WAITING_ON_USER' };
    case 'resolved': return { status: { in: ['RESOLVED', 'CLOSED'] } };
    case 'all': return {};
  }
}

/** A queue row: requester (account or contact form), assignee, SLA badge, and whether the ball is in our court. */
export function toQueueRow(t: QueueTicket) {
  const last = t.messages[0];
  return {
    id: t.id,
    reference: t.reference,
    subject: t.subject,
    category: t.category,
    priority: t.priority,
    status: t.status,
    source: t.source,
    requester: t.user ? { id: t.user.id, name: `${t.user.firstName} ${t.user.lastName}`, email: t.user.email, role: t.user.role } : { id: null, name: t.contactName ?? 'Unknown', email: t.contactEmail, role: null },
    assignee: t.assignedTo ? { id: t.assignedTo.id, name: `${t.assignedTo.firstName} ${t.assignedTo.lastName}` } : null,
    sla: staffSla(t),
    escalatedAt: t.escalatedAt?.toISOString() ?? null,
    reopenedCount: t.reopenedCount,
    csatRating: t.csatRating,
    messageCount: t._count.messages,
    lastMessageAt: (last?.createdAt ?? t.createdAt).toISOString(),
    waitingOnUs: isOpen(t.status) && t.status !== 'WAITING_ON_USER' && last?.authorType !== 'STAFF',
    createdAt: t.createdAt.toISOString(),
  };
}

export interface QueueQuery {
  view: QueueView;
  status?: SupportStatus;
  priority?: SupportPriority;
  category?: SupportCategory;
  assignee?: string;
  source?: 'APP' | 'CONTACT_FORM' | 'SYSTEM';
  q?: string;
  sort: 'priority' | 'oldest' | 'newest' | 'updated';
  page: number;
  pageSize: number;
}

/** The support desk for SmartDoc admins. Agents see references (date, status, hospital), never clinical content. */
export const supportDeskService = {
  async queue(me: string, query: QueueQuery) {
    const q = query.q;
    const where: Prisma.SupportTicketWhereInput = {
      mergedIntoId: null,
      AND: [
        viewFilter(query.view, me),
        query.status ? { status: query.status } : {},
        query.priority ? { priority: query.priority } : {},
        query.category ? { category: query.category } : {},
        query.source ? { source: query.source } : {},
        query.assignee === 'me' ? { assignedToId: me } : query.assignee === 'none' ? { assignedToId: null } : query.assignee ? { assignedToId: query.assignee } : {},
        q
          ? {
              OR: [
                { reference: { contains: q.toUpperCase() } },
                { subject: { contains: q, mode: 'insensitive' } },
                { contactEmail: { contains: q, mode: 'insensitive' } },
                { contactName: { contains: q, mode: 'insensitive' } },
                { user: { OR: [{ email: { contains: q, mode: 'insensitive' } }, { firstName: { contains: q, mode: 'insensitive' } }, { lastName: { contains: q, mode: 'insensitive' } }] } },
              ],
            }
          : {},
      ],
    };
    const bySla = query.sort === 'priority';
    const orderBy: Prisma.SupportTicketOrderByWithRelationInput[] = query.sort === 'oldest' || bySla ? [{ createdAt: 'asc' }] : query.sort === 'newest' ? [{ createdAt: 'desc' }] : [{ updatedAt: 'desc' }];
    const [rows, total, counts] = await Promise.all([
      repo.queue(where, orderBy, bySla ? 0 : (query.page - 1) * query.pageSize, bySla ? 500 : query.pageSize),
      repo.count(where),
      Promise.all(QUEUE_VIEWS.map((v) => repo.count({ mergedIntoId: null, ...viewFilter(v, me) }))),
    ]);
    let items = rows.map(toQueueRow);
    if (bySla) {
      // Most urgent first, then breached / due soon, then oldest.
      items = items
        .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || SLA_RANK[a.sla.state] - SLA_RANK[b.sla.state] || a.createdAt.localeCompare(b.createdAt))
        .slice((query.page - 1) * query.pageSize, query.page * query.pageSize);
    }
    return { items, total, counts: Object.fromEntries(QUEUE_VIEWS.map((v, i) => [v, counts[i]!])) as Record<QueueView, number> };
  },

  async load(id: string) {
    const t = await repo.findById(id);
    if (!t) throw notFound('Ticket');
    return t;
  },

  /** The full ticket for an agent: conversation, internal notes, requester account, linked references, history. */
  async detail(id: string) {
    const t = await repo.findForDesk(id);
    const all = await repo.messagesFor(id);
    const authors = new Map((await repo.fullNames([...new Set(all.map((m) => m.authorId).filter((x): x is string => !!x))])).map((u) => [u.id, `${u.firstName} ${u.lastName}`]));
    const requesterName = t.user ? `${t.user.firstName} ${t.user.lastName}` : (t.contactName ?? 'Requester');
    const [account, context, history] = await Promise.all([t.userId ? repo.requesterAccount(t.userId, id) : null, supportContextFor(t), repo.ticketHistory(id)]);
    const historyNames = new Map((await repo.fullNames([...new Set(history.map((h) => h.actorId).filter((x): x is string => !!x))])).map((u) => [u.id, `${u.firstName} ${u.lastName}`]));
    return {
      ...toQueueRow(t),
      contactPhone: t.contactPhone,
      escalationReason: t.escalationReason,
      firstResponseAt: t.firstResponseAt?.toISOString() ?? null,
      resolvedAt: t.resolvedAt?.toISOString() ?? null,
      csatComment: t.csatComment,
      mergedIntoId: t.mergedIntoId,
      requesterAccount: account
        ? {
            status: account.status,
            createdAt: account.createdAt.toISOString(),
            mfaEnabled: !!account.mfaEnabledAt,
            hospitals: account.memberships.map((m) => m.hospital.name),
            otherTickets: account.supportTickets.map((o) => ({ id: o.id, reference: o.reference, subject: o.subject, status: o.status, createdAt: o.createdAt.toISOString() })),
          }
        : null,
      context,
      messages: all.map((m) => ({
        id: m.id,
        authorType: m.authorType,
        authorName: m.authorType === 'STAFF' ? (authors.get(m.authorId ?? '') ?? 'Support') : m.authorType === 'SYSTEM' ? 'SmartDoc' : requesterName,
        body: decrypt(m.bodyEnc),
        createdAt: m.createdAt.toISOString(),
        attachments: m.attachments,
      })),
      notes: t.notes.map((n) => ({ id: n.id, author: `${n.author.firstName} ${n.author.lastName}`, body: n.body, createdAt: n.createdAt.toISOString() })),
      history: history.map((h) => ({ action: h.action, actor: h.actorId ? (historyNames.get(h.actorId) ?? null) : null, at: h.createdAt.toISOString(), metadata: h.metadata })),
    };
  },

  /** Reply to the requester (in-app + email, without the text). Default next status: waiting on the requester. */
  async postReply(t: SupportTicket, staffId: string, body: string, opts: { status?: SupportStatus; attachmentIds?: string[]; cannedReplyId?: string }) {
    if (t.mergedIntoId) throw conflict('This ticket was merged. Reply on the surviving ticket.');
    await addSupportMessage(t.id, 'STAFF', staffId, body, opts.attachmentIds);
    const status = opts.status ?? 'WAITING_ON_USER';
    const now = new Date();
    const updated = await repo.update(t.id, {
      status,
      lastStaffMessageAt: now,
      firstResponseAt: t.firstResponseAt ?? now,
      assignedTo: { connect: { id: t.assignedToId ?? staffId } },
      ...(status === 'RESOLVED' ? { resolvedAt: now } : status === 'CLOSED' ? { resolvedAt: t.resolvedAt ?? now, closedAt: now } : { resolvedAt: null, closedAt: null }),
    });
    if (opts.cannedReplyId) await repo.countCannedUse(opts.cannedReplyId);
    await tellRequester(updated, 'SmartDoc support replied', status === 'RESOLVED' ? 'We replied to your request and marked it resolved. If anything is still wrong, just reply. We’d also love to know how we did.' : 'We replied to your support request.');
    return updated;
  },

  async applyUpdate(t: SupportTicket, patch: { status?: SupportStatus; priority?: SupportPriority; category?: SupportCategory; assignedToId?: string | null }) {
    if (patch.assignedToId) {
      const a = await repo.user(patch.assignedToId);
      if (!a || a.status !== 'ACTIVE' || (a.role !== 'ADMIN' && a.role !== 'SUPER_ADMIN')) throw badRequest('Assign to an active SmartDoc administrator');
    }
    const now = new Date();
    const data: Prisma.SupportTicketUpdateInput = {
      ...(patch.priority ? { priority: patch.priority } : {}),
      ...(patch.category ? { category: patch.category } : {}),
      ...(patch.assignedToId !== undefined ? { assignedTo: patch.assignedToId ? { connect: { id: patch.assignedToId } } : { disconnect: true } } : {}),
    };
    if (patch.status && patch.status !== t.status) {
      data.status = patch.status;
      if (patch.status === 'RESOLVED') data.resolvedAt = now;
      if (patch.status === 'CLOSED') {
        data.closedAt = now;
        data.resolvedAt = t.resolvedAt ?? now;
      }
      if (isOpen(patch.status)) {
        data.resolvedAt = null;
        data.closedAt = null;
      }
    }
    const updated = await repo.update(t.id, data);
    if (patch.status === 'RESOLVED' && t.status !== 'RESOLVED') await tellRequester(updated, 'Your support request was resolved', 'We’ve marked your request as resolved. If anything is still wrong, reply within 14 days and we’ll pick it up again.');
    if (patch.assignedToId && patch.assignedToId !== t.assignedToId) await notify([patch.assignedToId], { type: 'support.assigned', title: `${t.reference} was assigned to you`, body: SUPPORT_CATEGORIES[updated.category].label, data: { ticketId: t.id } });
    return updated;
  },

  saveNote: (ticketId: string, authorId: string, body: string) => repo.addNote(ticketId, authorId, body),

  /** Fold a duplicate into another open ticket from the same requester: messages and notes move; the duplicate closes. */
  async mergeTickets(duplicateId: string, intoReference: string, staffId: string) {
    const [dup, into] = await Promise.all([repo.findById(duplicateId), repo.findByReference(intoReference)]);
    if (!into) throw notFound(`Ticket ${intoReference}`);
    if (!dup) throw notFound('Ticket');
    if (dup.id === into.id) throw badRequest('Choose a different ticket');
    if (dup.mergedIntoId || into.mergedIntoId) throw conflict('One of these tickets was already merged');
    const sameRequester = (dup.userId && dup.userId === into.userId) || (!dup.userId && !!dup.contactEmail && dup.contactEmail === into.contactEmail);
    if (!sameRequester) throw badRequest('Only tickets from the same person can be merged');
    if (!isOpen(into.status)) throw conflict('Merge into an open ticket');
    const [moved] = await repo.merge(dup, into.id, staffId);
    await systemNote(dup.id, `This request was merged into ${into.reference}.`);
    return { survivor: into, messagesMoved: moved.count };
  },

  async bulkUpdate(input: { ticketIds: string[]; action: 'assign' | 'unassign' | 'close' | 'resolve' | 'priority'; assignedToId?: string; priority?: SupportPriority }) {
    if (input.action === 'assign' && !input.assignedToId) throw badRequest('Choose who to assign to');
    if (input.action === 'priority' && !input.priority) throw badRequest('Choose a priority');
    const rows = await repo.findMany(input.ticketIds);
    const skipped: { id: string; reason: string }[] = input.ticketIds.filter((id) => !rows.some((r) => r.id === id)).map((id) => ({ id, reason: 'not_found' }));
    let updated = 0;
    for (const t of rows) {
      if (t.mergedIntoId) {
        skipped.push({ id: t.id, reason: 'merged' });
        continue;
      }
      if ((input.action === 'close' || input.action === 'resolve') && !isOpen(t.status)) {
        skipped.push({ id: t.id, reason: 'already_closed' });
        continue;
      }
      await supportDeskService.applyUpdate(
        t,
        input.action === 'assign' ? { assignedToId: input.assignedToId! } : input.action === 'unassign' ? { assignedToId: null } : input.action === 'priority' ? { priority: input.priority! } : { status: input.action === 'close' ? 'CLOSED' : 'RESOLVED' },
      );
      updated++;
    }
    return { updated, skipped };
  },

  async agents() {
    const agents = await repo.activeAgents();
    const load = await repo.openLoadByAgent(agents.map((a) => a.id));
    return agents.map((a) => ({ id: a.id, name: `${a.firstName} ${a.lastName}`, role: a.role, open: load.find((l) => l.assignedToId === a.id)?._count ?? 0 }));
  },

  // Saved replies
  cannedReplies: async (filter: { category?: SupportCategory; q?: string }) => ({ placeholders: ['first_name', 'reference', 'agent_name'], items: (await repo.cannedReplies(filter)).map(toCannedDto) }),
  createCanned: (createdById: string, input: { title: string; body: string; category?: SupportCategory | null }) => repo.createCanned({ title: input.title, body: input.body, category: input.category ?? null, createdById }),
  updateCanned: (id: string, input: Prisma.SupportCannedReplyUpdateInput) => repo.updateCanned(id, input).catch(() => { throw notFound('Saved reply'); }),
  deleteCanned: (id: string) => repo.deleteCanned(id),
  async renderCanned(id: string, ticketId: string, agentId: string) {
    const [c, t, me] = await Promise.all([repo.liveCanned(id), repo.ticketWithRequester(ticketId), repo.userOrThrow(agentId)]);
    if (!c || !t) throw notFound('Saved reply or ticket');
    return { id: c.id, title: c.title, body: renderTemplate(c.body, { first_name: t.user?.firstName ?? t.contactName?.split(' ')[0], reference: t.reference, agent_name: me.firstName }) };
  },

  // ─── Use cases (what the desk routes call). Audited with ids only, never message or note text. ───

  async ticket(meta: RequestMeta, id: string) {
    await this.load(id);
    await audit(meta, { action: 'admin.support.view', resourceType: 'support_ticket', resourceId: id });
    return this.detail(id);
  },

  async reply(meta: RequestMeta, staffId: string, id: string, input: BodyOf<typeof deskReply>) {
    const t = await this.load(id);
    await this.postReply(t, staffId, input.body, input);
    await audit(meta, { action: 'admin.support.reply', resourceType: 'support_ticket', resourceId: t.id, metadata: { status: input.status ?? 'WAITING_ON_USER', canned: !!input.cannedReplyId } });
    return this.detail(t.id);
  },

  async update(meta: RequestMeta, id: string, patch: BodyOf<typeof deskUpdate>) {
    const t = await this.load(id);
    await this.applyUpdate(t, patch);
    await audit(meta, { action: 'admin.support.update', resourceType: 'support_ticket', resourceId: t.id, metadata: { ...patch, from: { status: t.status, priority: t.priority, category: t.category, assignedToId: t.assignedToId } } });
    return this.detail(t.id);
  },

  async note(meta: RequestMeta, authorId: string, id: string, body: string) {
    const t = await this.load(id);
    const n = await this.saveNote(t.id, authorId, body);
    await audit(meta, { action: 'admin.support.note', resourceType: 'support_ticket', resourceId: t.id, metadata: { noteId: n.id } });
    return this.detail(t.id);
  },

  async merge(meta: RequestMeta, staffId: string, id: string, intoReference: string) {
    const r = await this.mergeTickets(id, intoReference, staffId);
    await audit(meta, { action: 'admin.support.merge', resourceType: 'support_ticket', resourceId: id, metadata: { into: r.survivor.id, messagesMoved: r.messagesMoved } });
    return { survivorId: r.survivor.id, messagesMoved: r.messagesMoved };
  },

  async bulk(meta: RequestMeta, input: BodyOf<typeof deskBulk>) {
    const r = await this.bulkUpdate(input);
    await audit(meta, { action: 'admin.support.bulk', resourceType: 'support_ticket', metadata: { action: input.action, updated: r.updated, skipped: r.skipped.length } });
    return r;
  },

  async cannedCreate(meta: RequestMeta, createdById: string, input: { title: string; body: string; category?: SupportCategory | null }) {
    const c = await this.createCanned(createdById, input);
    await audit(meta, { action: 'admin.support.canned.create', resourceType: 'support_canned_reply', resourceId: c.id });
    return toCannedDto(c);
  },

  async cannedUpdate(meta: RequestMeta, id: string, input: Prisma.SupportCannedReplyUpdateInput) {
    const c = await this.updateCanned(id, input);
    await audit(meta, { action: 'admin.support.canned.update', resourceType: 'support_canned_reply', resourceId: c.id });
    return toCannedDto(c);
  },

  async cannedDelete(meta: RequestMeta, id: string) {
    await this.deleteCanned(id);
    await audit(meta, { action: 'admin.support.canned.delete', resourceType: 'support_canned_reply', resourceId: id });
    return { ok: true as const };
  },
};
