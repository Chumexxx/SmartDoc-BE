import { randomInt } from 'node:crypto';
import type { SupportAuthor, SupportCategory, SupportPriority, SupportSource, SupportStatus, SupportTicket, User } from '@prisma/client';
import { badRequest, conflict, notFound } from '../errors/app-error.js';
import { decrypt, encrypt, randomToken, safeEqual, sha256 } from '../security/crypto.js';
import { env } from '../config/env.js';
import { sendEmail } from '../integrations/email.js';
import { notify } from './notifications.service.js';
import { slaState } from '../models/sla.model.js';
import { DOC_TYPES, putObject, sniffType } from '../integrations/storage.js';
import {
  AUTO_CLOSE_RESOLVED_DAYS,
  AUTO_RESOLVE_WAITING_DAYS,
  EMERGENCY_NOTICE,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_REOPENS,
  REOPEN_WINDOW_DAYS,
  SUPPORT_CATEGORIES,
  SUPPORT_SLA_HOURS,
} from '../config/support.config.js';
import { autoPriority, looksLikeEmergency, redactSensitive } from '../rules/support.rules.js';
import { SUPPORT_CONTACT } from '../config/support.config.js';
import type { RequestMeta } from '../models/request.model.js';
import type { BodyOf } from '../models/contract.model.js';
import type { contactForm, openTicket } from '../dtos/support.dto.js';
import { audit } from './audit.service.js';
import { supportRepository as repo } from '../repositories/support.repository.js';
import { isOpen, type TicketWithMessages } from '../models/support.model.js';

export { isOpen };
const DAY = 86400_000;
const HOUR = 3600_000;

// ─── References ────────────────────────────────────────────────────────────

const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
async function newReference() {
  for (let i = 0; i < 10; i++) {
    const ref = `SD-${Array.from({ length: 6 }, () => REF_ALPHABET[randomInt(REF_ALPHABET.length)]).join('')}`;
    if (!(await repo.referenceTaken(ref))) return ref;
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
  if (!isOpen(t.status)) return { state: 'done' as const, phase: null, dueAt: null, ageHours: Math.round((((t.resolvedAt?.getTime() ?? now) - t.createdAt.getTime()) / HOUR) * 10) / 10 };
  const p = slaPhase(t);
  if (t.status === 'WAITING_ON_USER') return { state: 'paused' as const, phase: p.phase, dueAt: p.dueAt.toISOString(), ageHours: Math.round(((now - t.createdAt.getTime()) / HOUR) * 10) / 10 };
  const s = slaState(t.createdAt, p.hours * HOUR, now);
  return { state: s.state, phase: p.phase, dueAt: s.dueAt, ageHours: s.ageHours };
}

/** Whether the ticket missed either promise (used by escalation and metrics). */
export function breached(t: SlaInput, now = Date.now()) {
  const h = SUPPORT_SLA_HOURS[t.priority];
  const firstLate = (t.firstResponseAt?.getTime() ?? now) > t.createdAt.getTime() + h.firstResponse * HOUR;
  const resolveLate = (t.resolvedAt?.getTime() ?? (isOpen(t.status) ? now : 0)) > t.createdAt.getTime() + h.resolution * HOUR;
  return firstLate ? 'first_response' : resolveLate ? 'resolution' : null;
}

/** Requester view: plain words, no internal states. */
export function customerSla(t: SlaInput, now = Date.now()) {
  if (!isOpen(t.status)) return { state: 'closed' as const, dueAt: null, message: null };
  if (t.status === 'WAITING_ON_USER') return { state: 'waiting_on_you' as const, dueAt: null, message: 'We replied and are waiting for you. Reply here and we’ll pick it up.' };
  const p = slaPhase(t);
  if (now > p.dueAt.getTime()) return { state: 'delayed' as const, dueAt: p.dueAt.toISOString(), message: 'This is taking longer than usual. Our team has been alerted and will reply as soon as possible.' };
  return {
    state: 'on_track' as const,
    dueAt: p.dueAt.toISOString(),
    message: p.phase === 'first_response' ? `We usually reply within ${p.hours} hour${p.hours === 1 ? '' : 's'}.` : `We aim to resolve this within ${SUPPORT_SLA_HOURS[t.priority].resolution} hours of you contacting us.`,
  };
}

// ─── Messages & attachments ────────────────────────────────────────────────

async function addMessage(ticketId: string, authorType: SupportAuthor, authorId: string | null, body: string, attachmentIds?: string[]) {
  const m = await repo.addMessage(ticketId, authorType, authorId, encrypt(authorType === 'STAFF' ? body : redactSensitive(body)));
  if (attachmentIds?.length) {
    if (authorType === 'SYSTEM' || !authorId) throw badRequest('Sign in to attach files');
    if (attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) throw badRequest(`Attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files`);
    if ((await repo.claimAttachments(authorId, attachmentIds, m.id)) !== attachmentIds.length) throw badRequest('One of the files can’t be attached. Upload it again.');
  }
  return m;
}
export const systemNote = (ticketId: string, text: string) => addMessage(ticketId, 'SYSTEM', null, text);

// ─── Requester view ────────────────────────────────────────────────────────

function reopenRules(t: SupportTicket, now = Date.now()) {
  const until = t.resolvedAt ? new Date(t.resolvedAt.getTime() + REOPEN_WINDOW_DAYS * DAY) : null;
  const inWindow = !!until && until.getTime() > now;
  const canReopen = (t.status === 'RESOLVED' || t.status === 'CLOSED') && !t.mergedIntoId && inWindow && t.reopenedCount < MAX_REOPENS;
  return { canReopen, reopensLeft: Math.max(0, MAX_REOPENS - t.reopenedCount), reopenUntil: until?.toISOString() ?? null };
}

async function contextFor(t: Pick<SupportTicket, 'encounterId' | 'paymentId'>) {
  const [encounter, payment] = await Promise.all([t.encounterId ? repo.encounterReference(t.encounterId) : null, t.paymentId ? repo.paymentReference(t.paymentId) : null]);
  return {
    encounter: encounter
      ? { id: encounter.id, title: encounter.title, status: encounter.status, triageLevel: encounter.triageLevel, createdAt: encounter.createdAt.toISOString(), hospital: encounter.hospital?.name ?? null, doctor: encounter.doctor ? `Dr ${encounter.doctor.firstName} ${encounter.doctor.lastName}` : null }
      : null,
    payment: payment ? { id: payment.id, amountKobo: payment.amountKobo, status: payment.status, reference: payment.reference, paidAt: payment.paidAt?.toISOString() ?? null, createdAt: payment.createdAt.toISOString() } : null,
  };
}
export { contextFor as supportContextFor };

/** What the requester sees: plain-language status, the conversation (never internal notes), and what they can do next. */
export async function customerView(t: TicketWithMessages | SupportTicket, withMessages: boolean) {
  const staffIds = 'messages' in t ? [...new Set(t.messages.filter((m) => m.authorType === 'STAFF' && m.authorId).map((m) => m.authorId!))] : [];
  const names = new Map((staffIds.length ? await repo.firstNames(staffIds) : []).map((u) => [u.id, u.firstName]));
  const merged = t.mergedIntoId ? await repo.referenceOf(t.mergedIntoId) : null;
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
            authorName: m.authorType === 'STAFF' ? `${names.get(m.authorId!) ?? 'SmartDoc'} · SmartDoc Support` : m.authorType === 'SYSTEM' ? 'SmartDoc' : 'You',
            body: decrypt(m.bodyEnc),
            createdAt: m.createdAt.toISOString(),
            attachments: m.attachments,
          }))
        : [],
  };
}

export const fullView = async (id: string) => customerView((await repo.findWithMessages(id))!, true);

// ─── Notifications to the requester (never the message text) ───────────────

const ticketLink = (t: Pick<SupportTicket, 'id' | 'reference'>, token?: string) =>
  token ? `${env.WEB_APP_URL}/support/view/${t.reference}#t=${token}` : `${env.WEB_APP_URL}/app/support/${t.id}`;

async function requesterContact(t: SupportTicket) {
  if (t.userId) {
    const u = await repo.user(t.userId);
    if (u && u.status !== 'DEACTIVATED') return { email: u.email, firstName: u.firstName };
  }
  return t.contactEmail ? { email: t.contactEmail, firstName: t.contactName?.split(' ')[0] ?? 'there' } : null;
}

export async function tellRequester(t: SupportTicket, title: string, line: string) {
  if (t.userId) await notify([t.userId], { type: 'support.update', title, body: 'Open SmartDoc to read it.', data: { ticketId: t.id } });
  const to = await requesterContact(t);
  if (to) {
    await sendEmail({
      to: to.email,
      subject: `${title} (${t.reference})`,
      text: `Hi ${to.firstName},\n\n${line}\n\n${t.userId ? `Open it in SmartDoc:\n${ticketLink(t)}` : 'Use the private link in our first email to read and reply.'}\n\nFor your privacy we never include messages in emails.`,
    });
  }
}

// ─── Requester actions ─────────────────────────────────────────────────────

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

/** Contact & support for signed-in users and the public contact form. */
export const supportService = {
  async recentContext(userId: string) {
    const [consultations, payments] = await repo.recentContextFor(userId);
    return { consultations: consultations.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })), payments: payments.map((p) => ({ ...p, createdAt: p.createdAt.toISOString() })) };
  },

  async upload(ownerId: string, file: Express.Multer.File | undefined) {
    if (!file) throw badRequest('Attach a file');
    const mimeType = await sniffType(file, DOC_TYPES);
    return repo.createUpload({ ownerId, storageKey: await putObject(file.buffer), mimeType, sizeBytes: file.size });
  },

  async listMine(userId: string, status: 'open' | 'closed' | 'all') {
    return Promise.all(
      (await repo.listForUser(userId, status)).map(async (t) => {
        const { messages, ...view } = await customerView(t, false);
        void messages;
        return { ...view, lastMessageAt: (t.messages[0]?.createdAt ?? t.createdAt).toISOString(), messageCount: t._count.messages, lastFromSupport: t.messages[0]?.authorType === 'STAFF' };
      }),
    );
  },

  async mine(userId: string, id: string) {
    const t = await repo.findById(id);
    if (!t || t.userId !== userId) throw notFound('Support request');
    return t;
  },

  /** For contact-form requesters: the token travels in a header, never a URL the server logs. */
  async byToken(reference: string, token: string) {
    const t = await repo.findByReference(reference);
    if (!t?.accessTokenHash || token.length < 20 || !safeEqual(t.accessTokenHash, sha256(token))) throw notFound('Support request');
    return t;
  },

  async createTicket(input: NewTicket) {
    const r = input.requester;
    if (input.encounterId) {
      if (!r) throw badRequest('Sign in to link a consultation');
      const e = await repo.encounterParties(input.encounterId);
      if (!e || (e.patientId !== r.id && e.doctorId !== r.id)) throw badRequest('That consultation isn’t yours');
    }
    if (input.paymentId) {
      if (!r) throw badRequest('Sign in to link a payment');
      if ((await repo.paymentOwner(input.paymentId))?.userId !== r.id) throw badRequest('That payment isn’t yours');
    }
    const subject = redactSensitive(input.subject.trim());
    const text = `${subject}\n${input.message}`;
    const priority: SupportPriority = autoPriority(input.category, text);
    const emergency = looksLikeEmergency(text);
    const hospital = r && (r.role === 'HOSPITAL' || r.role === 'DOCTOR') ? await repo.firstActiveHospital(r.id) : null;
    const token = r ? undefined : randomToken(24);

    const ticket = await repo.create({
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
      lastUserMessageAt: new Date(),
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
      await notify(await repo.activeAdminIds(), { type: 'support.new', title: `${priority === 'URGENT' ? 'Urgent' : 'High-priority'} support request ${ticket.reference}`, body: SUPPORT_CATEGORIES[input.category].label, data: { ticketId: ticket.id } }, { urgent: priority === 'URGENT' });
    }
    return { ticket, token, emergency };
  },

  /** A requester writes on their ticket. Writing on a resolved ticket reopens it (within the window and limit). */
  async addReply(t: SupportTicket, authorId: string | null, body: string, attachmentIds?: string[]) {
    if (t.mergedIntoId) throw conflict('This request was merged into another one. Reply there instead.');
    let reopened = false;
    if (!isOpen(t.status)) {
      if (!reopenRules(t).canReopen) throw conflict(`This request is closed. Please open a new one and mention ${t.reference}.`);
      reopened = true;
    }
    await addMessage(t.id, 'USER', authorId, body, attachmentIds);
    const updated = await repo.update(t.id, {
      lastUserMessageAt: new Date(),
      ...(reopened ? { status: 'OPEN', resolvedAt: null, closedAt: null, reopenedCount: { increment: 1 } } : t.status === 'WAITING_ON_USER' ? { status: 'OPEN' } : {}),
    });
    const who = updated.assignedToId ? [updated.assignedToId] : reopened ? await repo.activeAdminIds() : [];
    if (who.length) await notify(who, { type: 'support.reply', title: `${reopened ? 'Reopened' : 'New reply on'} ${t.reference}`, body: 'Open the support queue to read it.', data: { ticketId: t.id } });
    return { ticket: updated, reopened };
  },

  async saveRating(t: SupportTicket, rating: number, comment?: string) {
    if (isOpen(t.status)) throw conflict('You can rate this once it’s resolved');
    if (t.csatAt) throw conflict('You’ve already rated this request');
    return repo.update(t.id, { csatRating: rating, csatComment: comment ?? null, csatAt: new Date() });
  },

  async markResolved(t: SupportTicket) {
    if (!isOpen(t.status)) return t;
    const updated = await repo.update(t.id, { status: 'RESOLVED', resolvedAt: new Date() });
    await systemNote(t.id, `You marked this request as resolved. Reply within ${REOPEN_WINDOW_DAYS} days if you need us again.`);
    return updated;
  },

  // ─── Use cases (what the support routes call) ───

  /** Contact details, request categories and response targets for the contact screens. */
  info() {
    return {
      contact: SUPPORT_CONTACT,
      emergencyNotice: EMERGENCY_NOTICE,
      categories: Object.entries(SUPPORT_CATEGORIES).map(([key, v]) => ({ key: key as keyof typeof SUPPORT_CATEGORIES, ...v })),
      responseHours: { URGENT: SUPPORT_SLA_HOURS.URGENT.firstResponse, HIGH: SUPPORT_SLA_HOURS.HIGH.firstResponse, NORMAL: SUPPORT_SLA_HOURS.NORMAL.firstResponse, LOW: SUPPORT_SLA_HOURS.LOW.firstResponse },
    };
  },

  /** Does a draft read like a medical emergency (which support can't handle)? */
  emergencyCheck(text: string) {
    const emergency = looksLikeEmergency(text);
    return { emergency, notice: emergency ? EMERGENCY_NOTICE : null };
  },

  async uploadAttachment(ownerId: string, file: Express.Multer.File | undefined) {
    const a = await this.upload(ownerId, file);
    return { id: a.id, mimeType: a.mimeType, sizeBytes: a.sizeBytes };
  },

  /** A signed-in user opens a request (optionally linked to their consultation or payment). */
  async open(meta: RequestMeta, userId: string, input: BodyOf<typeof openTicket>) {
    const requester = await repo.userOrThrow(userId);
    const { ticket, emergency } = await this.createTicket({ requester, ...input, source: 'APP' });
    await audit(meta, { action: 'support.ticket.create', resourceType: 'support_ticket', resourceId: ticket.id, metadata: { category: ticket.category, priority: ticket.priority } });
    return { ...(await fullView(ticket.id)), emergency };
  },

  async view(userId: string, id: string) {
    await this.mine(userId, id);
    return fullView(id);
  },

  /** Reply on your own request; replying to a resolved one reopens it (within the window and limit). */
  async reply(meta: RequestMeta, userId: string, id: string, body: string, attachmentIds?: string[]) {
    const t = await this.mine(userId, id);
    const { reopened } = await this.addReply(t, userId, body, attachmentIds);
    await audit(meta, { action: reopened ? 'support.ticket.reopen' : 'support.ticket.reply', resourceType: 'support_ticket', resourceId: t.id });
    return fullView(t.id);
  },

  async resolve(meta: RequestMeta, userId: string, id: string) {
    const t = await this.mine(userId, id);
    await this.markResolved(t);
    await audit(meta, { action: 'support.ticket.resolve_by_user', resourceType: 'support_ticket', resourceId: t.id });
    return fullView(t.id);
  },

  async rate(meta: RequestMeta, userId: string, id: string, rating: number, comment?: string) {
    const t = await this.mine(userId, id);
    await this.saveRating(t, rating, comment);
    await audit(meta, { action: 'support.ticket.rate', resourceType: 'support_ticket', resourceId: t.id, metadata: { rating } });
    return fullView(t.id);
  },

  /** The public contact form. The reply link (with its private token) goes to the given email address. */
  async contact(meta: RequestMeta, body: BodyOf<typeof contactForm>) {
    const { ticket, emergency } = await this.createTicket({ requester: null, contact: { name: body.name, email: body.email, phone: body.phone }, subject: body.subject, category: body.category, message: body.message, source: 'CONTACT_FORM' });
    await audit(meta, { action: 'support.contact.create', resourceType: 'support_ticket', resourceId: ticket.id, metadata: { category: ticket.category } }, null);
    return { reference: ticket.reference, emergency, message: `Thanks, ${body.name.split(' ')[0]}. We’ve emailed you a private link to follow your request.` };
  },

  /** Following a contact-form request with its private link. */
  publicView: async (reference: string, token: string) => fullView((await supportService.byToken(reference, token)).id),

  async publicReply(reference: string, token: string, body: string) {
    const t = await this.byToken(reference, token);
    await this.addReply(t, null, body);
    return fullView(t.id);
  },
};

// ─── Timed jobs (every 15 minutes) ─────────────────────────────────────────

/** Escalate each open ticket once when it misses a promise; tell the assignee (or every admin). */
export async function escalateSupport(now = new Date()) {
  let escalated = 0;
  let admins: string[] | null = null;
  for (const t of await repo.openUnescalated()) {
    const why = breached(t, now.getTime());
    if (!why || !(await repo.claimEscalation(t.id, now, `${why}_sla_breached`))) continue;
    escalated++;
    const to = t.assignedToId ? [t.assignedToId] : (admins ??= await repo.activeAdminIds());
    await notify(to, { type: 'support.escalated', title: `${t.reference} is past its ${why === 'first_response' ? 'reply' : 'resolution'} target`, body: `${t.priority.toLowerCase()} priority · ${SUPPORT_CATEGORIES[t.category].label}`, data: { ticketId: t.id } }, { urgent: t.priority === 'URGENT' });
  }
  return escalated;
}

/** Resolve tickets left waiting on the requester; close resolved tickets once the reopen window has passed. */
export async function tidySupport(now = new Date()) {
  let resolved = 0;
  for (const t of await repo.waitingSince(new Date(now.getTime() - AUTO_RESOLVE_WAITING_DAYS * DAY))) {
    if (t.lastUserMessageAt && t.lastStaffMessageAt && t.lastUserMessageAt > t.lastStaffMessageAt) continue;
    await repo.update(t.id, { status: 'RESOLVED', resolvedAt: now });
    await systemNote(t.id, `We haven’t heard back in ${AUTO_RESOLVE_WAITING_DAYS} days, so we’ve marked this resolved. Reply within ${REOPEN_WINDOW_DAYS} days to reopen it.`);
    resolved++;
  }
  const closed = await repo.closeResolvedBefore(new Date(now.getTime() - AUTO_CLOSE_RESOLVED_DAYS * DAY), now);
  return { resolved, closed: closed.count };
}

// Shared with the support desk.
export { addMessage as addSupportMessage, requesterContact };
export type { SupportStatus };
