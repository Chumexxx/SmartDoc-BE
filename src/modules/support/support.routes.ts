import { Router, type Request } from 'express';
import { z } from 'zod';
import type { SupportTicket } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { defineRoute, idParam } from '../../core/http/define-route.js';
import { badRequest, notFound } from '../../core/errors/app-error.js';
import { safeEqual, sha256 } from '../../core/security/crypto.js';
import { otpLimiter } from '../../core/http/rate-limit.js';
import { audit } from '../audit/audit.service.js';
import { DOC_TYPES, memoryUpload, putObject, sniffType } from '../files/storage.service.js';
import { ATTACHMENT_MAX_MB, EMERGENCY_NOTICE, MESSAGE_MAX, SUPPORT_CATEGORIES, SUPPORT_CONTACT, SUPPORT_SLA_HOURS } from './support.config.js';
import { createTicket, customerView, loadWithMessages, rateTicket, requesterReply, requesterResolve } from './support.service.js';
import { looksLikeEmergency } from './support.rules.js';

/**
 * Contact & support for everyone: signed-in users (any role) open and follow tickets in the app; people without an
 * account (or who can't sign in) use the public contact form and follow their request through a secret link.
 */
export const supportRouter = Router();
const M = '/support';
const tags = ['Support'];

export const categoryEnum = z.enum(Object.keys(SUPPORT_CATEGORIES) as [keyof typeof SUPPORT_CATEGORIES, ...(keyof typeof SUPPORT_CATEGORIES)[]]);
const statusEnum = z.enum(['OPEN', 'IN_PROGRESS', 'WAITING_ON_USER', 'RESOLVED', 'CLOSED']);
const body = z.string().trim().min(2).max(MESSAGE_MAX);

const attachmentDto = z.object({ id: z.string(), mimeType: z.string(), sizeBytes: z.number() });
export const customerTicketDto = z.object({
  id: z.string(),
  reference: z.string(),
  subject: z.string(),
  category: categoryEnum,
  categoryLabel: z.string(),
  status: statusEnum,
  createdAt: z.string(),
  updatedAt: z.string(),
  sla: z.object({ state: z.enum(['on_track', 'delayed', 'waiting_on_you', 'closed']), dueAt: z.string().nullable(), message: z.string().nullable() }),
  canReply: z.boolean(),
  canReopen: z.boolean(),
  reopensLeft: z.number(),
  reopenUntil: z.string().nullable(),
  canRate: z.boolean(),
  rating: z.object({ rating: z.number(), comment: z.string().nullable(), at: z.string() }).nullable(),
  mergedInto: z.object({ id: z.string(), reference: z.string() }).nullable(),
  encounter: z.object({ id: z.string(), title: z.string(), createdAt: z.string() }).nullable(),
  payment: z.object({ id: z.string(), amountKobo: z.number(), status: z.string(), reference: z.string() }).nullable(),
  messages: z.array(z.object({ id: z.string(), author: z.enum(['you', 'support', 'system']), authorName: z.string(), body: z.string(), createdAt: z.string(), attachments: z.array(attachmentDto) })),
});

async function myTicket(userId: string, id: string) {
  const t = await prisma.supportTicket.findUnique({ where: { id } });
  if (!t || t.userId !== userId) throw notFound('Support request');
  return t;
}
const full = async (id: string) => customerView((await loadWithMessages(id))!, true);

// ─── Reference data ────────────────────────────────────────────────────────

defineRoute(supportRouter, M, {
  method: 'get',
  path: '/info',
  summary: 'Contact details, opening hours, request categories and response targets',
  tags,
  public: true,
  response: z.object({
    contact: z.object({ email: z.string(), phone: z.string(), whatsapp: z.string(), hours: z.string(), address: z.string(), dataProtectionEmail: z.string() }),
    emergencyNotice: z.string(),
    categories: z.array(z.object({ key: categoryEnum, label: z.string(), hint: z.string(), context: z.array(z.enum(['consultation', 'payment'])) })),
    responseHours: z.object({ URGENT: z.number(), HIGH: z.number(), NORMAL: z.number(), LOW: z.number() }),
  }),
  handler: () => ({
    contact: SUPPORT_CONTACT,
    emergencyNotice: EMERGENCY_NOTICE,
    categories: Object.entries(SUPPORT_CATEGORIES).map(([key, v]) => ({ key: key as keyof typeof SUPPORT_CATEGORIES, ...v })),
    responseHours: { URGENT: SUPPORT_SLA_HOURS.URGENT.firstResponse, HIGH: SUPPORT_SLA_HOURS.HIGH.firstResponse, NORMAL: SUPPORT_SLA_HOURS.NORMAL.firstResponse, LOW: SUPPORT_SLA_HOURS.LOW.firstResponse },
  }),
});

defineRoute(supportRouter, M, {
  method: 'get',
  path: '/context',
  summary: 'Your recent consultations and payments, to link to a new request',
  tags,
  response: z.object({
    consultations: z.array(z.object({ id: z.string(), title: z.string(), status: z.string(), createdAt: z.string() })),
    payments: z.array(z.object({ id: z.string(), amountKobo: z.number(), status: z.string(), reference: z.string(), createdAt: z.string() })),
  }),
  handler: async ({ auth }) => {
    const [encounters, payments] = await Promise.all([
      prisma.encounter.findMany({ where: { OR: [{ patientId: auth.userId }, { doctorId: auth.userId }] }, orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, title: true, status: true, createdAt: true } }),
      prisma.payment.findMany({ where: { userId: auth.userId }, orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, amountKobo: true, status: true, reference: true, createdAt: true } }),
    ]);
    return {
      consultations: encounters.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
      payments: payments.map((p) => ({ ...p, createdAt: p.createdAt.toISOString() })),
    };
  },
});

// ─── Signed-in requesters ──────────────────────────────────────────────────

defineRoute(supportRouter, M, {
  method: 'post',
  path: '/attachments',
  summary: `Upload a screenshot or document (image or PDF, up to ${ATTACHMENT_MAX_MB} MB) to attach to a support message`,
  tags,
  multipart: true,
  body: z.object({}),
  middleware: [memoryUpload(ATTACHMENT_MAX_MB).single('file')],
  status: 201,
  response: attachmentDto,
  handler: async ({ auth, req }) => {
    if (!req.file) throw badRequest('Attach a file');
    const mimeType = await sniffType(req.file, DOC_TYPES);
    const a = await prisma.attachment.create({ data: { ownerId: auth.userId, storageKey: await putObject(req.file.buffer), mimeType, sizeBytes: req.file.size } });
    return { id: a.id, mimeType: a.mimeType, sizeBytes: a.sizeBytes };
  },
});

defineRoute(supportRouter, M, {
  method: 'get',
  path: '/tickets',
  summary: 'Your support requests, newest activity first',
  tags,
  query: z.object({ status: z.enum(['open', 'closed', 'all']).default('all') }),
  response: z.array(customerTicketDto.omit({ messages: true }).extend({ lastMessageAt: z.string(), messageCount: z.number(), lastFromSupport: z.boolean() })),
  handler: async ({ auth, query }) => {
    const rows = await prisma.supportTicket.findMany({
      where: { userId: auth.userId, ...(query.status === 'open' ? { status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_ON_USER'] } } : query.status === 'closed' ? { status: { in: ['RESOLVED', 'CLOSED'] } } : {}) },
      orderBy: { updatedAt: 'desc' },
      take: 100,
      include: { messages: { orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true, authorType: true } }, _count: { select: { messages: true } } },
    });
    return Promise.all(
      rows.map(async (t) => {
        const { messages, ...view } = await customerView(t, false);
        void messages;
        return { ...view, lastMessageAt: (t.messages[0]?.createdAt ?? t.createdAt).toISOString(), messageCount: t._count.messages, lastFromSupport: t.messages[0]?.authorType === 'STAFF' };
      }),
    );
  },
});

const newTicketBody = z.object({
  subject: z.string().trim().min(4).max(150),
  category: categoryEnum,
  message: body,
  encounterId: z.uuid().optional(),
  paymentId: z.uuid().optional(),
  attachmentIds: z.array(z.uuid()).max(3).optional(),
});

defineRoute(supportRouter, M, {
  method: 'post',
  path: '/tickets',
  summary: 'Open a support request (optionally linked to one of your consultations or payments)',
  tags,
  body: newTicketBody,
  status: 201,
  response: customerTicketDto.extend({ emergency: z.boolean() }),
  handler: async ({ auth, body: b, req }) => {
    const requester = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
    const { ticket, emergency } = await createTicket({ requester, ...b, source: 'APP' });
    await audit(req, { action: 'support.ticket.create', resourceType: 'support_ticket', resourceId: ticket.id, metadata: { category: ticket.category, priority: ticket.priority } });
    return { ...(await full(ticket.id)), emergency };
  },
});

defineRoute(supportRouter, M, {
  method: 'get',
  path: '/tickets/:id',
  summary: 'One of your support requests with the conversation',
  tags,
  params: idParam,
  response: customerTicketDto,
  handler: async ({ auth, params }) => {
    await myTicket(auth.userId, params.id);
    return full(params.id);
  },
});

defineRoute(supportRouter, M, {
  method: 'post',
  path: '/tickets/:id/messages',
  summary: 'Reply on your request (replying to a resolved request within 14 days reopens it)',
  tags,
  params: idParam,
  body: z.object({ body, attachmentIds: z.array(z.uuid()).max(3).optional() }),
  response: customerTicketDto,
  handler: async ({ auth, params, body: b, req }) => {
    const t = await myTicket(auth.userId, params.id);
    const { reopened } = await requesterReply(t, auth.userId, b.body, b.attachmentIds);
    await audit(req, { action: reopened ? 'support.ticket.reopen' : 'support.ticket.reply', resourceType: 'support_ticket', resourceId: t.id });
    return full(t.id);
  },
});

defineRoute(supportRouter, M, {
  method: 'post',
  path: '/tickets/:id/resolve',
  summary: 'Mark your request as resolved',
  tags,
  params: idParam,
  response: customerTicketDto,
  handler: async ({ auth, params, req }) => {
    const t = await myTicket(auth.userId, params.id);
    await requesterResolve(t);
    await audit(req, { action: 'support.ticket.resolve_by_user', resourceType: 'support_ticket', resourceId: t.id });
    return full(t.id);
  },
});

defineRoute(supportRouter, M, {
  method: 'post',
  path: '/tickets/:id/rating',
  summary: 'Rate how we handled a resolved request (once)',
  tags,
  params: idParam,
  body: z.object({ rating: z.number().int().min(1).max(5), comment: z.string().trim().max(1000).optional() }),
  response: customerTicketDto,
  handler: async ({ auth, params, body: b, req }) => {
    const t = await myTicket(auth.userId, params.id);
    await rateTicket(t, b.rating, b.comment);
    await audit(req, { action: 'support.ticket.rate', resourceType: 'support_ticket', resourceId: t.id, metadata: { rating: b.rating } });
    return full(t.id);
  },
});

// ─── Public contact form & secret-link follow-up ────────────────────────────

defineRoute(supportRouter, M, {
  method: 'post',
  path: '/contact',
  summary: 'Contact SmartDoc without signing in. You get a reference and a private link to follow the request.',
  tags,
  public: true,
  middleware: [otpLimiter],
  body: z.object({
    name: z.string().trim().min(2).max(100),
    email: z.email().max(254).transform((v) => v.toLowerCase().trim()),
    phone: z.string().trim().regex(/^\+?[0-9 ]{7,20}$/).optional(),
    category: categoryEnum,
    subject: z.string().trim().min(4).max(150),
    message: body,
    /** Honeypot: real people never fill this hidden field */
    website: z.string().max(0).optional(),
  }),
  status: 201,
  response: z.object({ reference: z.string(), emergency: z.boolean(), message: z.string() }),
  handler: async ({ body: b, req }) => {
    const { ticket, emergency } = await createTicket({
      requester: null,
      contact: { name: b.name, email: b.email, phone: b.phone },
      subject: b.subject,
      category: b.category,
      message: b.message,
      source: 'CONTACT_FORM',
    });
    await audit(req, { action: 'support.contact.create', resourceType: 'support_ticket', resourceId: ticket.id, metadata: { category: ticket.category } }, null);
    return { reference: ticket.reference, emergency, message: `Thanks, ${b.name.split(' ')[0]}. We’ve emailed you a private link to follow your request.` };
  },
});

/** The secret link carries the token in the URL fragment; the web page sends it here in a header (never logged). */
async function byToken(reference: string, req: Request): Promise<SupportTicket> {
  const token = req.header('x-support-token') ?? '';
  const t = await prisma.supportTicket.findUnique({ where: { reference } });
  if (!t?.accessTokenHash || token.length < 20 || !safeEqual(t.accessTokenHash, sha256(token))) throw notFound('Support request');
  return t;
}

defineRoute(supportRouter, M, {
  method: 'get',
  path: '/public/:reference',
  summary: 'Follow a contact-form request with its private link (send the token in X-Support-Token)',
  tags,
  public: true,
  middleware: [otpLimiter],
  params: z.object({ reference: z.string().regex(/^SD-[A-Z0-9]{6}$/) }),
  response: customerTicketDto,
  handler: async ({ params, req }) => full((await byToken(params.reference, req)).id),
});

defineRoute(supportRouter, M, {
  method: 'post',
  path: '/public/:reference/messages',
  summary: 'Reply on a contact-form request with its private link',
  tags,
  public: true,
  middleware: [otpLimiter],
  params: z.object({ reference: z.string().regex(/^SD-[A-Z0-9]{6}$/) }),
  body: z.object({ body }),
  response: customerTicketDto,
  handler: async ({ params, body: b, req }) => {
    const t = await byToken(params.reference, req);
    await requesterReply(t, null, b.body);
    return full(t.id);
  },
});

defineRoute(supportRouter, M, {
  method: 'post',
  path: '/check',
  summary: 'Check a draft message: is it a medical emergency (support can’t help with those)?',
  tags,
  public: true,
  body: z.object({ text: z.string().max(MESSAGE_MAX) }),
  response: z.object({ emergency: z.boolean(), notice: z.string().nullable() }),
  handler: ({ body: b }) => {
    const emergency = looksLikeEmergency(b.text);
    return { emergency, notice: emergency ? EMERGENCY_NOTICE : null };
  },
});

