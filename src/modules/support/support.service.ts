import { randomInt } from 'node:crypto';
import type { Prisma, SupportAuthor, SupportCategory, SupportPriority, SupportSource, SupportStatus, SupportTicket, User } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { badRequest, conflict, notFound } from '../../core/errors/app-error.js';
import { decrypt, encrypt, randomToken, sha256 } from '../../core/security/crypto.js';
import { env } from '../../config/env.js';
import { sendEmail } from '../../integrations/email.js';
import { notify } from '../notifications/notification.service.js';
import { ADMIN_SLA, slaState } from '../analytics/analytics.sla.js';
import {
  AUTO_CLOSE_RESOLVED_DAYS,
  AUTO_RESOLVE_WAITING_DAYS,
  EMERGENCY_NOTICE,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_REOPENS,
  REOPEN_WINDOW_DAYS,
  SUPPORT_CATEGORIES,
  SUPPORT_SLA_HOURS,
} from './support.config.js';
import { autoPriority, looksLikeEmergency, redactSensitive } from './support.rules.js';

const DAY = 86400_000;
const HOUR = 3600_000;
const OPEN_STATUSES: SupportStatus[] = ['OPEN', 'IN_PROGRESS', 'WAITING_ON_USER'];
export const isOpen = (s: SupportStatus) => OPEN_STATUSES.includes(s);

// ─── References ────────────────────────────────────────────────────────────

const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
async function newReference() {
  for (let i = 0; i < 10; i++) {
    const ref = `SD-${Array.from({ length: 6 }, () => REF_ALPHABET[randomInt(REF_ALPHABET.length)]).join('')}`;
    if (!(await prisma.supportTicket.findUnique({ where: { reference: ref }, select: { id: true } }))) return ref;
  }
  throw new Error('Could not allocate a ticket reference');
}

// ─── SLA ───────────────────────────────────────────────────────────────────

type SlaInput = Pick<SupportTicket, 'priority' | 'status' | 'createdAt' | 'firstResponseAt' | 'resolvedAt'>;

/** Which promise we're currently measured against: the first reply, then the resolution. */
export function slaPhase(t: SlaInput) {
  const h = SUPPORT_SLA_HOURS[t.priority];
  const phase = t.firstResponseAt ? ('resolution' as const) : ('first_response' as const);
  const hours = phase === 'resolution' ? h.resolution : h.firstResponse;
  return { phase, hours, dueAt: new Date(t.createdAt.getTime() + hours * HOUR) };
}

/** Staff view: ok / due soon / breached against the current phase; paused while waiting on the requester. */
export function staffSla(t: SlaInput, now = Date.now()) {
  if (!isOpen(t.status)) return { state: 'done' as const, phase: null, dueAt: null, ageHours: Math.round(((t.resolvedAt?.getTime() ?? now) - t.createdAt.getTime()) / HOUR * 10) / 10 };
  const p = slaPhase(t);
  if (t.status === 'WAITING_ON_USER') return { state: 'paused' as const, phase: p.phase, dueAt: p.dueAt.toISOString(), ageHours: Math.round(((now - t.createdAt.getTime()) / HOUR) * 10) / 10 };
  const s = slaState(t.createdAt, p.hours * HOUR, now);
  return { state: s.state, phase: p.phase, dueAt: s.dueAt, ageHours: s.ageHours };
}

/** Whether the ticket missed either promise (used by escalation and metrics). */
export function breached(t: SlaInput, now = Date.now()) {
  const h = SUPPORT_SLA_HOURS[t.priority];
  const firstBy = t.createdAt.getTime() + h.firstResponse * HOUR;
  const resolveBy = t.createdAt.getTime() + h.resolution * HOUR;
  const firstLate = (t.firstResponseAt?.getTime() ?? now) > firstBy;
  const resolveLate = (t.resolvedAt?.getTime() ?? (isOpen(t.status) ? now : 0)) > resolveBy;
  return firstLate ? 'first_response' : resolveLate ? 'resolution' : null;
}

/** Requester view: plain words, no internal states. */
export function customerSla(t: SlaInput, now = Date.now()) {
  if (!isOpen(t.status)) return { state: 'closed' as const, dueAt: null, message: null };
  if (t.status === 'WAITING_ON_USER') return { state: 'waiting_on_you' as const, dueAt: null, message: 'We replied and are waiting for you. Reply here and we’ll pick it up.' };
  const p = slaPhase(t);
  if (now > p.dueAt.getTime()) {
    return { state: 'delayed' as const, dueAt: p.dueAt.toISOString(), message: 'This is taking longer than usual. Our team has been alerted and will reply as soon as possible.' };
  }
  return {
    state: 'on_track' as const,
    dueAt: p.dueAt.toISOString(),
    message: p.phase === 'first_response' ? `We usually reply within ${p.hours} hour${p.hours === 1 ? '' : 's'}.` : `We aim to resolve this within ${SUPPORT_SLA_HOURS[t.priority].resolution} hours of you contacting us.`,
  };
}

// ─── Messages & attachments ────────────────────────────────────────────────

async function claimAttachments(ownerId: string | null, ids: string[] | undefined, messageId: string) {
  if (!ids?.length) return;
  if (!ownerId) throw badRequest('Sign in to attach files');
  if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) throw badRequest(`Attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files`);
  const r = await prisma.attachment.updateMany({
    where: { id: { in: ids }, ownerId, encounterId: null, hospitalId: null, supportMessageId: null },
    data: { supportMessageId: messageId },
  });
  if (r.count !== ids.length) throw badRequest('One of the files can’t be attached. Upload it again.');
}

async function addMessage(ticketId: string, authorType: SupportAuthor, authorId: string | null, body: string, attachmentIds?: string[]) {
  const m = await prisma.supportMessage.create({ data: { ticketId, authorType, authorId, bodyEnc: encrypt(authorType === 'STAFF' ? body : redactSensitive(body)) } });
  await claimAttachments(authorType === 'SYSTEM' ? null : authorId, attachmentIds, m.id);
  return m;
}

export const systemNote = (ticketId: string, text: string) => addMessage(ticketId, 'SYSTEM', null, text);

// ─── Views ─────────────────────────────────────────────────────────────────

const messageInclude = {
  messages: { orderBy: { createdAt: 'asc' }, include: { attachments: { select: { id: true, mimeType: true, sizeBytes: true } } } },
} satisfies Prisma.SupportTicketInclude;
type TicketWithMessages = Prisma.SupportTicketGetPayload<{ include: typeof messageInclude }>;

async function staffNames(ids: (string | null)[]) {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  const rows = unique.length ? await prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, firstName: true } }) : [];
  return new Map(rows.map((r) => [r.id, r.firstName]));
}

async function contextFor(t: Pick<SupportTicket, 'encounterId' | 'paymentId'>) {
  const [encounter, payment] = await Promise.all([
    t.encounterId ? prisma.encounter.findUnique({ where: { id: t.encounterId }, select: { id: true, title: true, status: true, createdAt: true, triageLevel: true, hospital: { select: { name: true } }, doctor: { select: { firstName: true, lastName: true } } } }) : null,
    t.paymentId ? prisma.payment.findUnique({ where: { id: t.paymentId }, select: { id: true, amountKobo: true, status: true, reference: true, paidAt: true, createdAt: true } }) : null,
  ]);
  return {
    encounter: encounter
      ? { id: encounter.id, title: encounter.title, status: encounter.status, triageLevel: encounter.triageLevel, createdAt: encounter.createdAt.toISOString(), hospital: encounter.hospital?.name ?? null, doctor: encounter.doctor ? `Dr ${encounter.doctor.firstName} ${encounter.doctor.lastName}` : null }
      : null,
    payment: payment ? { id: payment.id, amountKobo: payment.amountKobo, status: payment.status, reference: payment.reference, paidAt: payment.paidAt?.toISOString() ?? null, createdAt: payment.createdAt.toISOString() } : null,
  };
}

function reopenRules(t: SupportTicket, now = Date.now()) {
  const until = t.resolvedAt ? new Date(t.resolvedAt.getTime() + REOPEN_WINDOW_DAYS * DAY) : null;
  const canReopen = (t.status === 'RESOLVED' || (t.status === 'CLOSED' && !!until && until.getTime() > now)) && !t.mergedIntoId && !!until && until.getTime() > now && t.reopenedCount < MAX_REOPENS;
  return { canReopen, reopensLeft: Math.max(0, MAX_REOPENS - t.reopenedCount), reopenUntil: until?.toISOString() ?? null };
}

export async function customerView(t: TicketWithMessages | SupportTicket, withMessages: boolean) {
  const names = 'messages' in t ? await staffNames(t.messages.map((m) => (m.authorType === 'STAFF' ? m.authorId : null))) : new Map();
  const merged = t.mergedIntoId ? await prisma.supportTicket.findUnique({ where: { id: t.mergedIntoId }, select: { id: true, reference: true } }) : null;
  const r = reopenRules(t);
  const ctx = withMessages ? await contextFor(t) : { encounter: null, payment: null };
  return {
    id: t.id,
    reference: t.reference,
    subject: t.subject,
    category: t.category,
    categoryLabel: SUPPORT_CATEGORIES[t.category].label,
    status: t.status,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    sla: customerSla(t),
    canReply: !t.mergedIntoId && (isOpen(t.status) || r.canReopen),
    ...r,
    canRate: !isOpen(t.status) && !t.csatAt && !t.mergedIntoId,
    rating: t.csatRating ? { rating: t.csatRating, comment: t.csatComment, at: t.csatAt!.toISOString() } : null,
    mergedInto: merged,
    encounter: ctx.encounter ? { id: ctx.encounter.id, title: ctx.encounter.title, createdAt: ctx.encounter.createdAt } : null,
    payment: ctx.payment ? { id: ctx.payment.id, amountKobo: ctx.payment.amountKobo, status: ctx.payment.status, reference: ctx.payment.reference } : null,
    messages:
      withMessages && 'messages' in t
        ? t.messages.map((m) => ({
            id: m.id,
            author: m.authorType === 'USER' ? ('you' as const) : m.authorType === 'STAFF' ? ('support' as const) : ('system' as const),
            authorName: m.authorType === 'STAFF' ? `${names.get(m.authorId) ?? 'SmartDoc'} · SmartDoc Support` : m.authorType === 'SYSTEM' ? 'SmartDoc' : 'You',
            body: decrypt(m.bodyEnc),
            createdAt: m.createdAt.toISOString(),
            attachments: m.attachments,
          }))
        : [],
  };
}

export const loadWithMessages = (id: string) => prisma.supportTicket.findUnique({ where: { id }, include: messageInclude });

// ─── Requester actions ─────────────────────────────────────────────────────

const ticketLink = (t: Pick<SupportTicket, 'id' | 'reference'>, token?: string) =>
  token ? `${env.WEB_APP_URL}/support/view/${t.reference}#t=${token}` : `${env.WEB_APP_URL}/app/support/${t.id}`;

async function requesterContact(t: SupportTicket) {
  if (t.userId) {
    const u = await prisma.user.findUnique({ where: { id: t.userId }, select: { email: true, firstName: true, status: true } });
    if (u && u.status !== 'DEACTIVATED') return { email: u.email, firstName: u.firstName };
  }
  return t.contactEmail ? { email: t.contactEmail, firstName: t.contactName?.split(' ')[0] ?? 'there' } : null;
}

const activeAdminIds = async () => (await prisma.user.findMany({ where: { role: { in: ['ADMIN', 'SUPER_ADMIN'] }, status: 'ACTIVE' }, select: { id: true } })).map((u) => u.id);

export interface NewTicket {
  requester: Pick<User, 'id' | 'role' | 'email' | 'firstName' | 'lastName'> | null;
  contact?: { name: string; email: string; phone?: string };
  subject: string;
  category: SupportCategory;
  message: string;
  encounterId?: string;
  paymentId?: string;
  attachmentIds?: string[];
  source: SupportSource;
}

export async function createTicket(input: NewTicket) {
  const r = input.requester;
  if (input.encounterId) {
    if (!r) throw badRequest('Sign in to link a consultation');
    const e = await prisma.encounter.findUnique({ where: { id: input.encounterId }, select: { patientId: true, doctorId: true } });
    if (!e || (e.patientId !== r.id && e.doctorId !== r.id)) throw badRequest('That consultation isn’t yours');
  }
  if (input.paymentId) {
    if (!r) throw badRequest('Sign in to link a payment');
    const p = await prisma.payment.findUnique({ where: { id: input.paymentId }, select: { userId: true } });
    if (!p || p.userId !== r.id) throw badRequest('That payment isn’t yours');
  }
  const subject = redactSensitive(input.subject.trim());
  const text = `${subject}\n${input.message}`;
  const priority: SupportPriority = autoPriority(input.category, text);
  const emergency = looksLikeEmergency(text);
  const hospital = r && (r.role === 'HOSPITAL' || r.role === 'DOCTOR') ? await prisma.hospitalMembership.findFirst({ where: { userId: r.id, active: true }, select: { hospitalId: true } }) : null;
  const token = r ? undefined : randomToken(24);
  const now = new Date();

  const ticket = await prisma.supportTicket.create({
    data: {
      reference: await newReference(),
      userId: r?.id ?? null,
      contactName: input.contact?.name ?? null,
      contactEmail: input.contact?.email ?? null,
      contactPhone: input.contact?.phone ?? null,
      accessTokenHash: token ? sha256(token) : null,
      subject,
      category: input.category,
      priority,
      source: input.source,
      encounterId: input.encounterId ?? null,
      paymentId: input.paymentId ?? null,
      hospitalId: hospital?.hospitalId ?? null,
      lastUserMessageAt: now,
    },
  });
  await addMessage(ticket.id, 'USER', r?.id ?? null, input.message, input.attachmentIds);
  if (emergency) await systemNote(ticket.id, EMERGENCY_NOTICE);

  const to = await requesterContact(ticket);
  const hours = SUPPORT_SLA_HOURS[priority].firstResponse;
  if (to) {
    await sendEmail({
      to: to.email,
      subject: `We got your request ${ticket.reference}`,
      text: `Hi ${to.firstName},\n\nThanks for contacting SmartDoc. Your reference is ${ticket.reference}. We usually reply within ${hours} hour${hours === 1 ? '' : 's'}.\n\nFollow your request here:\n${ticketLink(ticket, token)}\n\n${emergency ? `${EMERGENCY_NOTICE}\n\n` : ''}For your privacy we never include your messages in emails, and we will never ask for your password, PIN or codes.`,
    });
  }
  if (priority === 'URGENT' || priority === 'HIGH') {
    await notify(await activeAdminIds(), { type: 'support.new', title: `${priority === 'URGENT' ? 'Urgent' : 'High-priority'} support request ${ticket.reference}`, body: SUPPORT_CATEGORIES[input.category].label, data: { ticketId: ticket.id } }, { urgent: priority === 'URGENT' });
  }
  return { ticket, token, emergency };
}

/** A requester writes on their ticket. Writing on a resolved ticket reopens it (within the window and limit). */
export async function requesterReply(t: SupportTicket, authorId: string | null, body: string, attachmentIds?: string[]) {
  if (t.mergedIntoId) throw conflict('This request was merged into another one. Reply there instead.');
  let reopened = false;
  if (!isOpen(t.status)) {
    if (!reopenRules(t).canReopen) throw conflict(`This request is closed. Please open a new one${t.reference ? ` and mention ${t.reference}` : ''}.`);
    reopened = true;
  }
  await addMessage(t.id, 'USER', authorId, body, attachmentIds);
  const updated = await prisma.supportTicket.update({
    where: { id: t.id },
    data: {
      lastUserMessageAt: new Date(),
      ...(reopened ? { status: 'OPEN', resolvedAt: null, closedAt: null, reopenedCount: { increment: 1 } } : t.status === 'WAITING_ON_USER' ? { status: 'OPEN' } : {}),
    },
  });
  const who = updated.assignedToId ? [updated.assignedToId] : reopened ? await activeAdminIds() : [];
  if (who.length) await notify(who, { type: 'support.reply', title: `${reopened ? 'Reopened' : 'New reply on'} ${t.reference}`, body: 'Open the support queue to read it.', data: { ticketId: t.id } });
  return { ticket: updated, reopened };
}

export async function rateTicket(t: SupportTicket, rating: number, comment?: string) {
  if (isOpen(t.status)) throw conflict('You can rate this once it’s resolved');
  if (t.csatAt) throw conflict('You’ve already rated this request');
  return prisma.supportTicket.update({ where: { id: t.id }, data: { csatRating: rating, csatComment: comment ?? null, csatAt: new Date() } });
}

export async function requesterResolve(t: SupportTicket) {
  if (!isOpen(t.status)) return t;
  const updated = await prisma.supportTicket.update({ where: { id: t.id }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  await systemNote(t.id, 'You marked this request as resolved. Reply within 14 days if you need us again.');
  return updated;
}

// ─── Staff actions ─────────────────────────────────────────────────────────

async function tellRequester(t: SupportTicket, title: string, line: string, token?: string) {
  if (t.userId) await notify([t.userId], { type: 'support.update', title, body: 'Open SmartDoc to read it.', data: { ticketId: t.id } });
  const to = await requesterContact(t);
  if (to) {
    await sendEmail({
      to: to.email,
      subject: `${title} (${t.reference})`,
      text: `Hi ${to.firstName},\n\n${line}\n\n${t.userId ? `Open it in SmartDoc:\n${ticketLink(t)}` : 'Use the link in our first email to read and reply.'}${token ? `\n${ticketLink(t, token)}` : ''}\n\nFor your privacy we never include messages in emails.`,
    });
  }
}

export async function staffReply(t: SupportTicket, staffId: string, body: string, opts: { status?: SupportStatus; attachmentIds?: string[] }) {
  if (t.mergedIntoId) throw conflict('This ticket was merged. Reply on the surviving ticket.');
  await addMessage(t.id, 'STAFF', staffId, body, opts.attachmentIds);
  const status = opts.status ?? 'WAITING_ON_USER';
  const now = new Date();
  const updated = await prisma.supportTicket.update({
    where: { id: t.id },
    data: {
      status,
      lastStaffMessageAt: now,
      firstResponseAt: t.firstResponseAt ?? now,
      assignedToId: t.assignedToId ?? staffId,
      ...(status === 'RESOLVED' ? { resolvedAt: now } : status === 'CLOSED' ? { resolvedAt: t.resolvedAt ?? now, closedAt: now } : { resolvedAt: null, closedAt: null }),
    },
  });
  await tellRequester(updated, 'SmartDoc support replied', status === 'RESOLVED' ? 'We replied to your request and marked it resolved. If anything is still wrong, just reply. We’d also love to know how we did.' : 'We replied to your support request.');
  return updated;
}

export async function staffUpdate(t: SupportTicket, patch: { status?: SupportStatus; priority?: SupportPriority; category?: SupportCategory; assignedToId?: string | null }) {
  if (patch.assignedToId) {
    const a = await prisma.user.findUnique({ where: { id: patch.assignedToId }, select: { role: true, status: true } });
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
    if (patch.status === 'CLOSED') { data.closedAt = now; data.resolvedAt = t.resolvedAt ?? now; }
    if (isOpen(patch.status)) { data.resolvedAt = null; data.closedAt = null; }
  }
  const updated = await prisma.supportTicket.update({ where: { id: t.id }, data });
  if (patch.status === 'RESOLVED' && t.status !== 'RESOLVED') await tellRequester(updated, 'Your support request was resolved', 'We’ve marked your request as resolved. If anything is still wrong, reply within 14 days and we’ll pick it up again.');
  if (patch.assignedToId && patch.assignedToId !== t.assignedToId) await notify([patch.assignedToId], { type: 'support.assigned', title: `${t.reference} was assigned to you`, body: SUPPORT_CATEGORIES[updated.category].label, data: { ticketId: t.id } });
  return updated;
}

/** Fold a duplicate into another ticket from the same requester: messages and notes move; the duplicate closes. */
export async function mergeTickets(duplicateId: string, intoId: string, staffId: string) {
  if (duplicateId === intoId) throw badRequest('Choose a different ticket');
  const [dup, into] = await Promise.all([prisma.supportTicket.findUnique({ where: { id: duplicateId } }), prisma.supportTicket.findUnique({ where: { id: intoId } })]);
  if (!dup || !into) throw notFound('Ticket');
  if (dup.mergedIntoId || into.mergedIntoId) throw conflict('One of these tickets was already merged');
  const sameRequester = (dup.userId && dup.userId === into.userId) || (!dup.userId && !!dup.contactEmail && dup.contactEmail === into.contactEmail);
  if (!sameRequester) throw badRequest('Only tickets from the same person can be merged');
  if (!isOpen(into.status)) throw conflict('Merge into an open ticket');
  const [moved] = await prisma.$transaction([
    prisma.supportMessage.updateMany({ where: { ticketId: dup.id }, data: { ticketId: into.id } }),
    prisma.supportNote.updateMany({ where: { ticketId: dup.id }, data: { ticketId: into.id } }),
    prisma.supportTicket.update({ where: { id: dup.id }, data: { status: 'CLOSED', closedAt: new Date(), resolvedAt: dup.resolvedAt ?? new Date(), mergedIntoId: into.id } }),
    prisma.supportNote.create({ data: { ticketId: into.id, authorId: staffId, body: `Merged ${dup.reference} into this ticket.` } }),
  ]);
  await systemNote(dup.id, `This request was merged into ${into.reference}.`);
  return { messagesMoved: moved.count, survivor: into };
}

// ─── Timed jobs (every 15 minutes) ─────────────────────────────────────────

/** Escalate each open ticket once when it misses a promise; tell the assignee (or every admin). */
export async function escalateSupport(now = new Date()) {
  const open = await prisma.supportTicket.findMany({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] }, escalatedAt: null, mergedIntoId: null }, take: 500 });
  let escalated = 0;
  let admins: string[] | null = null;
  for (const t of open) {
    const why = breached(t, now.getTime());
    if (!why) continue;
    const claimed = await prisma.supportTicket.updateMany({ where: { id: t.id, escalatedAt: null }, data: { escalatedAt: now, escalationReason: `${why}_sla_breached` } });
    if (!claimed.count) continue;
    escalated++;
    const to = t.assignedToId ? [t.assignedToId] : (admins ??= await activeAdminIds());
    await notify(to, { type: 'support.escalated', title: `${t.reference} is past its ${why === 'first_response' ? 'reply' : 'resolution'} target`, body: `${t.priority.toLowerCase()} priority · ${SUPPORT_CATEGORIES[t.category].label}`, data: { ticketId: t.id } }, { urgent: t.priority === 'URGENT' });
  }
  return escalated;
}

/** Resolve tickets left waiting on the requester; close resolved tickets once the reopen window has passed. */
export async function tidySupport(now = new Date()) {
  const stale = await prisma.supportTicket.findMany({ where: { status: 'WAITING_ON_USER', lastStaffMessageAt: { lt: new Date(now.getTime() - AUTO_RESOLVE_WAITING_DAYS * DAY) } }, take: 500 });
  for (const t of stale) {
    if (t.lastUserMessageAt && t.lastStaffMessageAt && t.lastUserMessageAt > t.lastStaffMessageAt) continue;
    await prisma.supportTicket.update({ where: { id: t.id }, data: { status: 'RESOLVED', resolvedAt: now } });
    await systemNote(t.id, `We haven’t heard back in ${AUTO_RESOLVE_WAITING_DAYS} days, so we’ve marked this resolved. Reply within ${REOPEN_WINDOW_DAYS} days to reopen it.`);
  }
  const closed = await prisma.supportTicket.updateMany({ where: { status: 'RESOLVED', resolvedAt: { lt: new Date(now.getTime() - AUTO_CLOSE_RESOLVED_DAYS * DAY) } }, data: { status: 'CLOSED', closedAt: now } });
  return { resolved: stale.length, closed: closed.count };
}

export { ADMIN_SLA };
