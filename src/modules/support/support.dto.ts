import { z } from 'zod';
import { metricDto } from '../analytics/analytics.metrics.js';
import { rangeDto, rangeQuery } from '../analytics/analytics.range.js';
import { MESSAGE_MAX, SUPPORT_CATEGORIES } from './support.config.js';
import { QUEUE_VIEWS } from './support-desk.service.js';

const idParam = z.object({ id: z.uuid() });
const ok = z.object({ ok: z.literal(true) });
const referenceParam = z.object({ reference: z.string().regex(/^SD-[A-Z0-9]{6}$/) });

export const categoryEnum = z.enum(Object.keys(SUPPORT_CATEGORIES) as [keyof typeof SUPPORT_CATEGORIES, ...(keyof typeof SUPPORT_CATEGORIES)[]]);
export const statusEnum = z.enum(['OPEN', 'IN_PROGRESS', 'WAITING_ON_USER', 'RESOLVED', 'CLOSED']);
export const priorityEnum = z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']);
const messageBody = z.string().trim().min(2).max(MESSAGE_MAX);
const attachmentDto = z.object({ id: z.string(), mimeType: z.string(), sizeBytes: z.number() });

/** What a requester sees about their own request (never staff notes or internal states). */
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

// ─── Requester contracts ───────────────────────────────────────────────────

export const supportInfo = {
  response: z.object({
    contact: z.object({ email: z.string(), phone: z.string(), whatsapp: z.string(), hours: z.string(), address: z.string(), dataProtectionEmail: z.string() }),
    emergencyNotice: z.string(),
    categories: z.array(z.object({ key: categoryEnum, label: z.string(), hint: z.string(), context: z.array(z.enum(['consultation', 'payment'])) })),
    responseHours: z.object({ URGENT: z.number(), HIGH: z.number(), NORMAL: z.number(), LOW: z.number() }),
  }),
};
export const supportContext = {
  response: z.object({
    consultations: z.array(z.object({ id: z.string(), title: z.string(), status: z.string(), createdAt: z.string() })),
    payments: z.array(z.object({ id: z.string(), amountKobo: z.number(), status: z.string(), reference: z.string(), createdAt: z.string() })),
  }),
};
export const uploadSupportFile = { body: z.object({}), response: attachmentDto };
export const myTickets = {
  query: z.object({ status: z.enum(['open', 'closed', 'all']).default('all') }),
  response: z.array(customerTicketDto.omit({ messages: true }).extend({ lastMessageAt: z.string(), messageCount: z.number(), lastFromSupport: z.boolean() })),
};
export const openTicket = {
  body: z.object({
    subject: z.string().trim().min(4).max(150),
    category: categoryEnum,
    message: messageBody,
    encounterId: z.uuid().optional(),
    paymentId: z.uuid().optional(),
    attachmentIds: z.array(z.uuid()).max(3).optional(),
  }),
  response: customerTicketDto.extend({ emergency: z.boolean() }),
};
export const myTicket = { params: idParam, response: customerTicketDto };
export const replyToTicket = { params: idParam, body: z.object({ body: messageBody, attachmentIds: z.array(z.uuid()).max(3).optional() }), response: customerTicketDto };
export const resolveTicket = { params: idParam, response: customerTicketDto };
export const rateTicket = { params: idParam, body: z.object({ rating: z.number().int().min(1).max(5), comment: z.string().trim().max(1000).optional() }), response: customerTicketDto };
export const contactForm = {
  body: z.object({
    name: z.string().trim().min(2).max(100),
    email: z.email().max(254).transform((v) => v.toLowerCase().trim()),
    phone: z.string().trim().regex(/^\+?[0-9 ]{7,20}$/).optional(),
    category: categoryEnum,
    subject: z.string().trim().min(4).max(150),
    message: messageBody,
    /** Honeypot: real people never fill this hidden field */
    website: z.string().max(0).optional(),
  }),
  response: z.object({ reference: z.string(), emergency: z.boolean(), message: z.string() }),
};
export const publicTicket = { params: referenceParam, response: customerTicketDto };
export const publicReply = { params: referenceParam, body: z.object({ body: messageBody }), response: customerTicketDto };
export const emergencyCheck = { body: z.object({ text: z.string().max(MESSAGE_MAX) }), response: z.object({ emergency: z.boolean(), notice: z.string().nullable() }) };

// ─── Support desk contracts ────────────────────────────────────────────────

const slaDto = z.object({ state: z.enum(['ok', 'due_soon', 'breached', 'paused', 'done']), phase: z.enum(['first_response', 'resolution']).nullable(), dueAt: z.string().nullable(), ageHours: z.number() });
export const queueRowDto = z.object({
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
export const ticketDetailDto = queueRowDto.extend({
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
  messages: z.array(z.object({ id: z.string(), authorType: z.enum(['USER', 'STAFF', 'SYSTEM']), authorName: z.string(), body: z.string(), createdAt: z.string(), attachments: z.array(attachmentDto) })),
  notes: z.array(z.object({ id: z.string(), author: z.string(), body: z.string(), createdAt: z.string() })),
  history: z.array(z.object({ action: z.string(), actor: z.string().nullable(), at: z.string(), metadata: z.unknown() })),
});
const countsDto = z.object(Object.fromEntries(QUEUE_VIEWS.map((v) => [v, z.number()])) as Record<(typeof QUEUE_VIEWS)[number], z.ZodNumber>);

export const deskQueue = {
  query: z.object({
    view: z.enum(QUEUE_VIEWS).default('open'),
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
  response: z.object({ items: z.array(queueRowDto), total: z.number(), counts: countsDto }),
};
export const deskTicket = { params: idParam, response: ticketDetailDto };
export const deskReply = { params: idParam, body: z.object({ body: z.string().trim().min(1).max(MESSAGE_MAX), status: statusEnum.optional(), attachmentIds: z.array(z.uuid()).max(3).optional(), cannedReplyId: z.uuid().optional() }), response: ticketDetailDto };
export const deskUpdate = { params: idParam, body: z.object({ status: statusEnum, priority: priorityEnum, category: categoryEnum, assignedToId: z.uuid().nullable() }).partial().strict(), response: ticketDetailDto };
export const deskNote = { params: idParam, body: z.object({ body: z.string().trim().min(1).max(4000) }), response: ticketDetailDto };
export const deskMerge = { params: idParam, body: z.object({ intoReference: z.string().trim().toUpperCase() }), response: z.object({ survivorId: z.string(), messagesMoved: z.number() }) };
export const deskBulk = {
  body: z.object({ ticketIds: z.array(z.uuid()).min(1).max(100), action: z.enum(['assign', 'unassign', 'close', 'resolve', 'priority']), assignedToId: z.uuid().optional(), priority: priorityEnum.optional() }),
  response: z.object({ updated: z.number(), skipped: z.array(z.object({ id: z.string(), reason: z.string() })) }),
};
export const deskAgents = { response: z.array(z.object({ id: z.string(), name: z.string(), role: z.string(), open: z.number() })) };

export const cannedDto = z.object({ id: z.string(), title: z.string(), body: z.string(), category: categoryEnum.nullable(), useCount: z.number(), createdBy: z.string(), updatedAt: z.string() });
export const toCannedDto = (c: { id: string; title: string; body: string; category: z.infer<typeof categoryEnum> | null; useCount: number; updatedAt: Date; createdBy: { firstName: string; lastName: string } }) => ({
  id: c.id,
  title: c.title,
  body: c.body,
  category: c.category,
  useCount: c.useCount,
  createdBy: `${c.createdBy.firstName} ${c.createdBy.lastName}`,
  updatedAt: c.updatedAt.toISOString(),
});
const cannedBody = z.object({ title: z.string().trim().min(1).max(120), body: z.string().trim().min(1).max(4000), category: categoryEnum.nullable().optional() });
export const listCanned = { query: z.object({ category: categoryEnum.optional(), q: z.string().trim().max(100).optional() }), response: z.object({ placeholders: z.array(z.string()), items: z.array(cannedDto) }) };
export const createCanned = { body: cannedBody, response: cannedDto };
export const updateCanned = { params: idParam, body: cannedBody.partial(), response: cannedDto };
export const deleteCanned = { params: idParam, response: ok };
export const renderCanned = { params: idParam, body: z.object({ ticketId: z.uuid() }), response: z.object({ id: z.string(), title: z.string(), body: z.string() }) };

const groupDto = z.object({ key: z.string(), opened: z.number(), resolved: z.number(), breached: z.number(), medianFirstResponseHours: z.number().nullable(), csatAverage: z.number().nullable() });
const hoursDistDto = z.object({ n: z.number(), avg: z.number().nullable(), p50: z.number().nullable(), p90: z.number().nullable() });
export const deskMetrics = {
  query: rangeQuery,
  response: z.object({
    range: rangeDto,
    totals: z.object({ opened: metricDto, resolved: metricDto, slaBreachedPct: metricDto, reopenRatePct: metricDto, csatAverage: metricDto, csatResponses: metricDto, contactFormSharePct: metricDto }),
    firstResponseHours: hoursDistDto,
    resolutionHours: hoursDistDto,
    targets: z.record(z.string(), z.object({ firstResponse: z.number(), resolution: z.number() })),
    series: z.array(z.object({ bucket: z.string(), opened: z.number(), resolved: z.number() })),
    byCategory: z.array(groupDto.extend({ label: z.string() })),
    byAgent: z.array(groupDto.extend({ name: z.string() })),
    backlog: z.object({ open: z.number(), waitingOnRequester: z.number(), urgent: z.number(), buckets: z.array(z.object({ key: z.string(), label: z.string(), count: z.number() })) }),
    csatDistribution: z.array(z.object({ rating: z.number(), count: z.number() })),
  }),
};
