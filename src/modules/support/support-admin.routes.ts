import { Router } from 'express';
import { z } from 'zod';
import type { Prisma, SupportTicket } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { defineRoute, idParam, okResponse } from '../../core/http/define-route.js';
import { badRequest, notFound } from '../../core/errors/app-error.js';
import { decrypt } from '../../core/security/crypto.js';
import { audit } from '../audit/audit.service.js';
import { MESSAGE_MAX, SUPPORT_CATEGORIES } from './support.config.js';
import { categoryEnum } from './support.routes.js';
import { breached, isOpen, mergeTickets, staffReply, staffSla, staffUpdate } from './support.service.js';
import { renderTemplate } from './support.rules.js';

/**
 * The support desk for SmartDoc administrators. Agents see requester details and linked consultation / payment
 * *references* (date, status, hospital), never clinical content. Every action is audited with ids only.
 */
export const supportAdminRouter = Router();
const M = '/admin/support';
const base = { tags: ['Admin support'], admin: true as const, permissions: ['admin:support:manage' as const] };

const statusEnum = z.enum(['OPEN', 'IN_PROGRESS', 'WAITING_ON_USER', 'RESOLVED', 'CLOSED']);
const priorityEnum = z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']);
const slaDto = z.object({ state: z.enum(['ok', 'due_soon', 'breached', 'paused', 'done']), phase: z.enum(['first_response', 'resolution']).nullable(), dueAt: z.string().nullable(), ageHours: z.number() });

const queueRow = z.object({
  id: z.string(),
  reference: z.string(),
  subject: z.string(),
  category: categoryEnum,
  priority: priorityEnum,
  status: statusEnum,
  source: z.enum(['APP', 'CONTACT_FORM', 'SYSTEM']),
  requester: z.object({ id: z.string().nullable(), name: z.string(), email: z.string().nullable(), role: z.string().nullable() }),
  assignee: z.object({ id: z.string(), name: z.string() }).nullable(),
  sla: slaDto,
  escalatedAt: z.string().nullable(),
  reopenedCount: z.number(),
  csatRating: z.number().nullable(),
  messageCount: z.number(),
  lastMessageAt: z.string(),
  waitingOnUs: z.boolean(),
  createdAt: z.string(),
});

const rowInclude = {
  user: { select: { id: true, firstName: true, lastName: true, email: true, role: true } },
  assignedTo: { select: { id: true, firstName: true, lastName: true } },
  _count: { select: { messages: true } },
  messages: { orderBy: { createdAt: 'desc' as const }, take: 1, select: { createdAt: true, authorType: true } },
} satisfies Prisma.SupportTicketInclude;

function toRow(t: Prisma.SupportTicketGetPayload<{ include: typeof rowInclude }>) {
  const last = t.messages[0];
  return {
    id: t.id,
    reference: t.reference,
    subject: t.subject,
    category: t.category,
    priority: t.priority,
    status: t.status,
    source: t.source,
    requester: t.user
      ? { id: t.user.id, name: `${t.user.firstName} ${t.user.lastName}`, email: t.user.email, role: t.user.role }
      : { id: null, name: t.contactName ?? 'Unknown', email: t.contactEmail, role: null },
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

const OPEN = ['OPEN', 'IN_PROGRESS', 'WAITING_ON_USER'] as const;
const PRIORITY_RANK = { URGENT: 0, HIGH: 1, NORMAL: 2, LOW: 3 } as const;

defineRoute(supportAdminRouter, M, {
  ...base,
  method: 'get',
  path: '/tickets',
  summary: 'Support queue with views, filters, SLA badges and counts per view',
  query: z.object({
    view: z.enum(['mine', 'unassigned', 'open', 'urgent', 'breached', 'waiting', 'resolved', 'all']).default('open'),
    status: statusEnum.optional(),
    priority: priorityEnum.optional(),
    category: categoryEnum.optional(),
    assignee: z.string().optional(),
    source: z.enum(['APP', 'CONTACT_FORM', 'SYSTEM']).optional(),
    q: z.string().trim().max(100).optional(),
    sort: z.enum(['priority', 'oldest', 'newest', 'updated']).default('priority'),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(50),
  }),
  response: z.object({
    items: z.array(queueRow),
    total: z.number(),
    counts: z.object({ mine: z.number(), unassigned: z.number(), open: z.number(), urgent: z.number(), breached: z.number(), waiting: z.number(), resolved: z.number(), all: z.number() }),
  }),
  handler: async ({ auth, query }) => {
    const views: Record<string, Prisma.SupportTicketWhereInput> = {
      mine: { assignedToId: auth.userId, status: { in: [...OPEN] } },
      unassigned: { assignedToId: null, status: { in: ['OPEN', 'IN_PROGRESS'] } },
      open: { status: { in: [...OPEN] } },
      urgent: { priority: { in: ['URGENT', 'HIGH'] }, status: { in: ['OPEN', 'IN_PROGRESS'] } },
      breached: { escalatedAt: { not: null }, status: { in: ['OPEN', 'IN_PROGRESS'] } },
      waiting: { status: 'WAITING_ON_USER' },
      resolved: { status: { in: ['RESOLVED', 'CLOSED'] } },
      all: {},
    };
    const q = query.q;
    const where: Prisma.SupportTicketWhereInput = {
      mergedIntoId: null,
      AND: [
        views[query.view]!,
        query.status ? { status: query.status } : {},
        query.priority ? { priority: query.priority } : {},
        query.category ? { category: query.category } : {},
        query.source ? { source: query.source } : {},
        query.assignee === 'me' ? { assignedToId: auth.userId } : query.assignee === 'none' ? { assignedToId: null } : query.assignee ? { assignedToId: query.assignee } : {},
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
    const orderBy: Prisma.SupportTicketOrderByWithRelationInput[] =
      query.sort === 'oldest' ? [{ createdAt: 'asc' }] : query.sort === 'newest' ? [{ createdAt: 'desc' }] : query.sort === 'updated' ? [{ updatedAt: 'desc' }] : [{ createdAt: 'asc' }];
    const [rows, total, ...counts] = await Promise.all([
      prisma.supportTicket.findMany({ where, include: rowInclude, orderBy, take: query.sort === 'priority' ? 500 : query.pageSize, skip: query.sort === 'priority' ? 0 : (query.page - 1) * query.pageSize }),
      prisma.supportTicket.count({ where }),
      ...Object.values(views).map((v) => prisma.supportTicket.count({ where: { mergedIntoId: null, ...v } })),
    ]);
    let items = rows.map(toRow);
    if (query.sort === 'priority') {
      // Most urgent first, then breached / due soon, then oldest.
      const slaRank = { breached: 0, due_soon: 1, ok: 2, paused: 3, done: 4 } as const;
      items = items
        .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || slaRank[a.sla.state] - slaRank[b.sla.state] || a.createdAt.localeCompare(b.createdAt))
        .slice((query.page - 1) * query.pageSize, query.page * query.pageSize);
    }
    const keys = Object.keys(views) as (keyof typeof views)[];
    return { items, total, counts: Object.fromEntries(keys.map((k, i) => [k, counts[i]!])) as Record<'mine' | 'unassigned' | 'open' | 'urgent' | 'breached' | 'waiting' | 'resolved' | 'all', number> };
  },
});

const detailDto = queueRow.extend({
  contactPhone: z.string().nullable(),
  escalationReason: z.string().nullable(),
  firstResponseAt: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  csatComment: z.string().nullable(),
  mergedIntoId: z.string().nullable(),
  requesterAccount: z
    .object({ status: z.string(), createdAt: z.string(), mfaEnabled: z.boolean(), hospitals: z.array(z.string()), otherTickets: z.array(z.object({ id: z.string(), reference: z.string(), subject: z.string(), status: statusEnum, createdAt: z.string() })) })
    .nullable(),
  context: z.object({
    encounter: z.object({ id: z.string(), title: z.string(), status: z.string(), triageLevel: z.string().nullable(), createdAt: z.string(), hospital: z.string().nullable(), doctor: z.string().nullable() }).nullable(),
    payment: z.object({ id: z.string(), amountKobo: z.number(), status: z.string(), reference: z.string(), paidAt: z.string().nullable(), createdAt: z.string() }).nullable(),
  }),
  messages: z.array(z.object({ id: z.string(), authorType: z.enum(['USER', 'STAFF', 'SYSTEM']), authorName: z.string(), body: z.string(), createdAt: z.string(), attachments: z.array(z.object({ id: z.string(), mimeType: z.string(), sizeBytes: z.number() })) })),
  notes: z.array(z.object({ id: z.string(), author: z.string(), body: z.string(), createdAt: z.string() })),
  history: z.array(z.object({ action: z.string(), actor: z.string().nullable(), at: z.string(), metadata: z.unknown() })),
});

async function loadTicket(id: string) {
  const t = await prisma.supportTicket.findUnique({ where: { id } });
  if (!t) throw notFound('Ticket');
  return t;
}

async function detail(id: string) {
  const t = await prisma.supportTicket.findUniqueOrThrow({
    where: { id },
    include: {
      ...rowInclude,
      notes: { orderBy: { createdAt: 'asc' }, include: { author: { select: { firstName: true, lastName: true } } } },
    },
  });
  const all = await prisma.supportMessage.findMany({ where: { ticketId: id }, orderBy: { createdAt: 'asc' }, include: { attachments: { select: { id: true, mimeType: true, sizeBytes: true } } } });
  const authorIds = [...new Set(all.map((m) => m.authorId).filter((x): x is string => !!x))];
  const authors = new Map((await prisma.user.findMany({ where: { id: { in: authorIds } }, select: { id: true, firstName: true, lastName: true } })).map((u) => [u.id, `${u.firstName} ${u.lastName}`]));
  const requesterName = t.user ? `${t.user.firstName} ${t.user.lastName}` : (t.contactName ?? 'Requester');

  const [account, ctx, history] = await Promise.all([
    t.userId
      ? prisma.user.findUnique({ where: { id: t.userId }, include: { memberships: { where: { active: true }, include: { hospital: { select: { name: true } } } }, supportTickets: { where: { id: { not: id } }, orderBy: { createdAt: 'desc' }, take: 5 } } })
      : null,
    (async () => {
      const [encounter, payment] = await Promise.all([
        t.encounterId ? prisma.encounter.findUnique({ where: { id: t.encounterId }, select: { id: true, title: true, status: true, triageLevel: true, createdAt: true, hospital: { select: { name: true } }, doctor: { select: { firstName: true, lastName: true } } } }) : null,
        t.paymentId ? prisma.payment.findUnique({ where: { id: t.paymentId } }) : null,
      ]);
      return {
        encounter: encounter ? { id: encounter.id, title: encounter.title, status: encounter.status, triageLevel: encounter.triageLevel, createdAt: encounter.createdAt.toISOString(), hospital: encounter.hospital?.name ?? null, doctor: encounter.doctor ? `Dr ${encounter.doctor.firstName} ${encounter.doctor.lastName}` : null } : null,
        payment: payment ? { id: payment.id, amountKobo: payment.amountKobo, status: payment.status, reference: payment.reference, paidAt: payment.paidAt?.toISOString() ?? null, createdAt: payment.createdAt.toISOString() } : null,
      };
    })(),
    prisma.auditLog.findMany({ where: { resourceType: 'support_ticket', resourceId: id }, orderBy: { createdAt: 'asc' }, take: 100 }),
  ]);

  return {
    ...toRow(t),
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
    context: ctx,
    messages: all.map((m) => ({
      id: m.id,
      authorType: m.authorType,
      authorName: m.authorType === 'STAFF' ? (authors.get(m.authorId ?? '') ?? 'Support') : m.authorType === 'SYSTEM' ? 'SmartDoc' : requesterName,
      body: decrypt(m.bodyEnc),
      createdAt: m.createdAt.toISOString(),
      attachments: m.attachments,
    })),
    notes: t.notes.map((n) => ({ id: n.id, author: `${n.author.firstName} ${n.author.lastName}`, body: n.body, createdAt: n.createdAt.toISOString() })),
    history: await (async () => {
      const ids = [...new Set(history.map((h) => h.actorId).filter((x): x is string => !!x))];
      const names = new Map((await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } })).map((u) => [u.id, `${u.firstName} ${u.lastName}`]));
      return history.map((h) => ({ action: h.action, actor: h.actorId ? (names.get(h.actorId) ?? null) : null, at: h.createdAt.toISOString(), metadata: h.metadata }));
    })(),
  };
}

defineRoute(supportAdminRouter, M, {
  ...base,
  method: 'get',
  path: '/tickets/:id',
  summary: 'A ticket with the conversation, internal notes, requester account, linked references and history',
  params: idParam,
  response: detailDto,
  handler: async ({ params, req }) => {
    await loadTicket(params.id);
    await audit(req, { action: 'admin.support.view', resourceType: 'support_ticket', resourceId: params.id });
    return detail(params.id);
  },
});

defineRoute(supportAdminRouter, M, {
  ...base,
  method: 'post',
  path: '/tickets/:id/reply',
  summary: 'Reply to the requester (they’re notified in the app and by email, without the message text). Sets the status (default: waiting on the requester).',
  params: idParam,
  body: z.object({ body: z.string().trim().min(1).max(MESSAGE_MAX), status: statusEnum.optional(), attachmentIds: z.array(z.uuid()).max(3).optional(), cannedReplyId: z.uuid().optional() }),
  response: detailDto,
  handler: async ({ auth, params, body, req }) => {
    const t = await loadTicket(params.id);
    await staffReply(t, auth.userId, body.body, { status: body.status, attachmentIds: body.attachmentIds });
    if (body.cannedReplyId) await prisma.supportCannedReply.updateMany({ where: { id: body.cannedReplyId }, data: { useCount: { increment: 1 } } });
    await audit(req, { action: 'admin.support.reply', resourceType: 'support_ticket', resourceId: t.id, metadata: { status: body.status ?? 'WAITING_ON_USER', canned: !!body.cannedReplyId } });
    return detail(t.id);
  },
});

defineRoute(supportAdminRouter, M, {
  ...base,
  method: 'patch',
  path: '/tickets/:id',
  summary: 'Change status, priority, category or assignee',
  params: idParam,
  body: z.object({ status: statusEnum, priority: priorityEnum, category: categoryEnum, assignedToId: z.uuid().nullable() }).partial().strict(),
  response: detailDto,
  handler: async ({ params, body, req }) => {
    const t = await loadTicket(params.id);
    await staffUpdate(t, body);
    await audit(req, { action: 'admin.support.update', resourceType: 'support_ticket', resourceId: t.id, metadata: { ...body, from: { status: t.status, priority: t.priority, category: t.category, assignedToId: t.assignedToId } } });
    return detail(t.id);
  },
});

defineRoute(supportAdminRouter, M, {
  ...base,
  method: 'post',
  path: '/tickets/:id/notes',
  summary: 'Add an internal note (staff only; never shown to the requester)',
  params: idParam,
  body: z.object({ body: z.string().trim().min(1).max(4000) }),
  response: detailDto,
  handler: async ({ auth, params, body, req }) => {
    const t = await loadTicket(params.id);
    const n = await prisma.supportNote.create({ data: { ticketId: t.id, authorId: auth.userId, body: body.body } });
    await audit(req, { action: 'admin.support.note', resourceType: 'support_ticket', resourceId: t.id, metadata: { noteId: n.id } });
    return detail(t.id);
  },
});

defineRoute(supportAdminRouter, M, {
  ...base,
  method: 'post',
  path: '/tickets/:id/merge',
  summary: 'Merge this ticket (a duplicate) into another open ticket from the same person',
  params: idParam,
  body: z.object({ intoReference: z.string().trim().toUpperCase() }),
  response: z.object({ survivorId: z.string(), messagesMoved: z.number() }),
  handler: async ({ auth, params, body, req }) => {
    const into = await prisma.supportTicket.findUnique({ where: { reference: body.intoReference } });
    if (!into) throw notFound(`Ticket ${body.intoReference}`);
    const r = await mergeTickets(params.id, into.id, auth.userId);
    await audit(req, { action: 'admin.support.merge', resourceType: 'support_ticket', resourceId: params.id, metadata: { into: into.id, messagesMoved: r.messagesMoved } });
    return { survivorId: into.id, messagesMoved: r.messagesMoved };
  },
});

defineRoute(supportAdminRouter, M, {
  ...base,
  method: 'post',
  path: '/tickets/bulk',
  summary: 'Assign, prioritise or close up to 100 tickets at once',
  body: z.object({
    ticketIds: z.array(z.uuid()).min(1).max(100),
    action: z.enum(['assign', 'unassign', 'close', 'resolve', 'priority']),
    assignedToId: z.uuid().optional(),
    priority: priorityEnum.optional(),
  }),
  response: z.object({ updated: z.number(), skipped: z.array(z.object({ id: z.string(), reason: z.string() })) }),
  handler: async ({ body, req }) => {
    if (body.action === 'assign' && !body.assignedToId) throw badRequest('Choose who to assign to');
    if (body.action === 'priority' && !body.priority) throw badRequest('Choose a priority');
    const rows = await prisma.supportTicket.findMany({ where: { id: { in: body.ticketIds } } });
    const skipped: { id: string; reason: string }[] = body.ticketIds.filter((id) => !rows.some((r) => r.id === id)).map((id) => ({ id, reason: 'not_found' }));
    let updated = 0;
    for (const t of rows) {
      if (t.mergedIntoId) { skipped.push({ id: t.id, reason: 'merged' }); continue; }
      if ((body.action === 'close' || body.action === 'resolve') && !isOpen(t.status)) { skipped.push({ id: t.id, reason: 'already_closed' }); continue; }
      await staffUpdate(t, body.action === 'assign' ? { assignedToId: body.assignedToId! } : body.action === 'unassign' ? { assignedToId: null } : body.action === 'priority' ? { priority: body.priority! } : { status: body.action === 'close' ? 'CLOSED' : 'RESOLVED' });
      updated++;
    }
    await audit(req, { action: 'admin.support.bulk', resourceType: 'support_ticket', metadata: { action: body.action, updated, skipped: skipped.length } });
    return { updated, skipped };
  },
});

defineRoute(supportAdminRouter, M, {
  ...base,
  method: 'get',
  path: '/agents',
  summary: 'People who can be assigned tickets, with their open load',
  response: z.array(z.object({ id: z.string(), name: z.string(), role: z.string(), open: z.number() })),
  handler: async () => {
    const agents = await prisma.user.findMany({ where: { role: { in: ['ADMIN', 'SUPER_ADMIN'] }, status: 'ACTIVE' }, select: { id: true, firstName: true, lastName: true, role: true } });
    const load = await prisma.supportTicket.groupBy({ by: ['assignedToId'], where: { status: { in: [...OPEN] }, assignedToId: { in: agents.map((a) => a.id) } }, _count: true });
    return agents.map((a) => ({ id: a.id, name: `${a.firstName} ${a.lastName}`, role: a.role, open: load.find((l) => l.assignedToId === a.id)?._count ?? 0 }));
  },
});

// ─── Canned replies ────────────────────────────────────────────────────────

const cannedDto = z.object({ id: z.string(), title: z.string(), body: z.string(), category: categoryEnum.nullable(), useCount: z.number(), createdBy: z.string(), updatedAt: z.string() });
const toCanned = (c: Prisma.SupportCannedReplyGetPayload<{ include: { createdBy: { select: { firstName: true; lastName: true } } } }>) => ({
  id: c.id, title: c.title, body: c.body, category: c.category, useCount: c.useCount, createdBy: `${c.createdBy.firstName} ${c.createdBy.lastName}`, updatedAt: c.updatedAt.toISOString(),
});
const cannedInclude = { createdBy: { select: { firstName: true, lastName: true } } } as const;

defineRoute(supportAdminRouter, M, {
  ...base,
  method: 'get',
  path: '/canned-replies',
  summary: 'Saved replies (most used first). Placeholders: {{first_name}}, {{reference}}, {{agent_name}}',
  query: z.object({ category: categoryEnum.optional(), q: z.string().trim().max(100).optional() }),
  response: z.object({ placeholders: z.array(z.string()), items: z.array(cannedDto) }),
  handler: async ({ query }) => {
    const items = await prisma.supportCannedReply.findMany({
      where: { deletedAt: null, ...(query.category ? { OR: [{ category: query.category }, { category: null }] } : {}), ...(query.q ? { OR: [{ title: { contains: query.q, mode: 'insensitive' } }, { body: { contains: query.q, mode: 'insensitive' } }] } : {}) },
      include: cannedInclude,
      orderBy: [{ useCount: 'desc' }, { title: 'asc' }],
    });
    return { placeholders: ['first_name', 'reference', 'agent_name'], items: items.map(toCanned) };
  },
});

const cannedBody = z.object({ title: z.string().trim().min(1).max(120), body: z.string().trim().min(1).max(4000), category: categoryEnum.nullable().optional() });
defineRoute(supportAdminRouter, M, {
  ...base,
  method: 'post',
  path: '/canned-replies',
  summary: 'Save a reply for reuse',
  body: cannedBody,
  status: 201,
  response: cannedDto,
  handler: async ({ auth, body, req }) => {
    const c = await prisma.supportCannedReply.create({ data: { title: body.title, body: body.body, category: body.category ?? null, createdById: auth.userId }, include: cannedInclude });
    await audit(req, { action: 'admin.support.canned.create', resourceType: 'support_canned_reply', resourceId: c.id });
    return toCanned(c);
  },
});

defineRoute(supportAdminRouter, M, {
  ...base,
  method: 'patch',
  path: '/canned-replies/:id',
  summary: 'Edit a saved reply',
  params: idParam,
  body: cannedBody.partial(),
  response: cannedDto,
  handler: async ({ params, body, req }) => {
    const c = await prisma.supportCannedReply.update({ where: { id: params.id }, data: body, include: cannedInclude }).catch(() => { throw notFound('Saved reply'); });
    await audit(req, { action: 'admin.support.canned.update', resourceType: 'support_canned_reply', resourceId: c.id });
    return toCanned(c);
  },
});

defineRoute(supportAdminRouter, M, {
  ...base,
  method: 'delete',
  path: '/canned-replies/:id',
  summary: 'Delete a saved reply',
  params: idParam,
  response: okResponse,
  handler: async ({ params, req }) => {
    await prisma.supportCannedReply.updateMany({ where: { id: params.id }, data: { deletedAt: new Date() } });
    await audit(req, { action: 'admin.support.canned.delete', resourceType: 'support_canned_reply', resourceId: params.id });
    return { ok: true as const };
  },
});

defineRoute(supportAdminRouter, M, {
  ...base,
  method: 'post',
  path: '/canned-replies/:id/render',
  summary: 'Fill a saved reply’s placeholders for a ticket',
  params: idParam,
  body: z.object({ ticketId: z.uuid() }),
  response: z.object({ id: z.string(), title: z.string(), body: z.string() }),
  handler: async ({ auth, params, body }) => {
    const [c, t, me] = await Promise.all([
      prisma.supportCannedReply.findFirst({ where: { id: params.id, deletedAt: null } }),
      prisma.supportTicket.findUnique({ where: { id: body.ticketId }, include: { user: { select: { firstName: true } } } }),
      prisma.user.findUniqueOrThrow({ where: { id: auth.userId }, select: { firstName: true } }),
    ]);
    if (!c || !t) throw notFound('Saved reply or ticket');
    return { id: c.id, title: c.title, body: renderTemplate(c.body, { first_name: t.user?.firstName ?? t.contactName?.split(' ')[0], reference: t.reference, agent_name: me.firstName }) };
  },
});

export const ticketBreached = (t: SupportTicket) => breached(t);
export const categoryLabels = Object.fromEntries(Object.entries(SUPPORT_CATEGORIES).map(([k, v]) => [k, v.label]));
