import type { CtxOf, PublicCtxOf, ResOf } from '../routes/define-route.js';
import { audit } from '../services/audit.service.js';
import { EMERGENCY_NOTICE, SUPPORT_CATEGORIES, SUPPORT_CONTACT, SUPPORT_SLA_HOURS } from '../config/support.config.js';
import { looksLikeEmergency } from '../rules/support.rules.js';
import { fullView, supportService as svc } from '../services/support.service.js';
import { supportRepository } from '../repositories/support.repository.js';
import type {
  contactForm,
  emergencyCheck,
  myTicket,
  myTickets,
  openTicket,
  publicReply,
  publicTicket,
  rateTicket,
  replyToTicket,
  resolveTicket,
  supportContext,
  supportInfo,
  uploadSupportFile,
} from '../dtos/support.dto.js';

/** Contact & support for requesters: signed-in users (any role), and the public contact form with its private link. */
export const supportController = {
  info: (): ResOf<typeof supportInfo> => ({
    contact: SUPPORT_CONTACT,
    emergencyNotice: EMERGENCY_NOTICE,
    categories: Object.entries(SUPPORT_CATEGORIES).map(([key, v]) => ({ key: key as keyof typeof SUPPORT_CATEGORIES, ...v })),
    responseHours: { URGENT: SUPPORT_SLA_HOURS.URGENT.firstResponse, HIGH: SUPPORT_SLA_HOURS.HIGH.firstResponse, NORMAL: SUPPORT_SLA_HOURS.NORMAL.firstResponse, LOW: SUPPORT_SLA_HOURS.LOW.firstResponse },
  }),

  context: ({ auth }: CtxOf<typeof supportContext>): Promise<ResOf<typeof supportContext>> => svc.recentContext(auth.userId),

  async upload({ auth, req }: CtxOf<typeof uploadSupportFile>): Promise<ResOf<typeof uploadSupportFile>> {
    const a = await svc.upload(auth.userId, req.file);
    return { id: a.id, mimeType: a.mimeType, sizeBytes: a.sizeBytes };
  },

  list: ({ auth, query }: CtxOf<typeof myTickets>): Promise<ResOf<typeof myTickets>> => svc.listMine(auth.userId, query.status),

  async open({ auth, body, req }: CtxOf<typeof openTicket>): Promise<ResOf<typeof openTicket>> {
    const requester = await supportRepository.userOrThrow(auth.userId);
    const { ticket, emergency } = await svc.create({ requester, ...body, source: 'APP' });
    await audit(req, { action: 'support.ticket.create', resourceType: 'support_ticket', resourceId: ticket.id, metadata: { category: ticket.category, priority: ticket.priority } });
    return { ...(await fullView(ticket.id)), emergency };
  },

  async get({ auth, params }: CtxOf<typeof myTicket>): Promise<ResOf<typeof myTicket>> {
    await svc.mine(auth.userId, params.id);
    return fullView(params.id);
  },

  async reply({ auth, params, body, req }: CtxOf<typeof replyToTicket>): Promise<ResOf<typeof replyToTicket>> {
    const t = await svc.mine(auth.userId, params.id);
    const { reopened } = await svc.reply(t, auth.userId, body.body, body.attachmentIds);
    await audit(req, { action: reopened ? 'support.ticket.reopen' : 'support.ticket.reply', resourceType: 'support_ticket', resourceId: t.id });
    return fullView(t.id);
  },

  async resolve({ auth, params, req }: CtxOf<typeof resolveTicket>): Promise<ResOf<typeof resolveTicket>> {
    const t = await svc.mine(auth.userId, params.id);
    await svc.resolve(t);
    await audit(req, { action: 'support.ticket.resolve_by_user', resourceType: 'support_ticket', resourceId: t.id });
    return fullView(t.id);
  },

  async rate({ auth, params, body, req }: CtxOf<typeof rateTicket>): Promise<ResOf<typeof rateTicket>> {
    const t = await svc.mine(auth.userId, params.id);
    await svc.rate(t, body.rating, body.comment);
    await audit(req, { action: 'support.ticket.rate', resourceType: 'support_ticket', resourceId: t.id, metadata: { rating: body.rating } });
    return fullView(t.id);
  },

  async contact({ body, req }: PublicCtxOf<typeof contactForm>): Promise<ResOf<typeof contactForm>> {
    const { ticket, emergency } = await svc.create({ requester: null, contact: { name: body.name, email: body.email, phone: body.phone }, subject: body.subject, category: body.category, message: body.message, source: 'CONTACT_FORM' });
    await audit(req, { action: 'support.contact.create', resourceType: 'support_ticket', resourceId: ticket.id, metadata: { category: ticket.category } }, null);
    return { reference: ticket.reference, emergency, message: `Thanks, ${body.name.split(' ')[0]}. We’ve emailed you a private link to follow your request.` };
  },

  /** The private link carries the token in the URL fragment; the page sends it here in X-Support-Token (never logged). */
  publicGet: async ({ params, req }: PublicCtxOf<typeof publicTicket>): Promise<ResOf<typeof publicTicket>> => fullView((await svc.byToken(params.reference, req.header('x-support-token') ?? '')).id),

  async publicReply({ params, body, req }: PublicCtxOf<typeof publicReply>): Promise<ResOf<typeof publicReply>> {
    const t = await svc.byToken(params.reference, req.header('x-support-token') ?? '');
    await svc.reply(t, null, body.body);
    return fullView(t.id);
  },

  check({ body }: PublicCtxOf<typeof emergencyCheck>): ResOf<typeof emergencyCheck> {
    const emergency = looksLikeEmergency(body.text);
    return { emergency, notice: emergency ? EMERGENCY_NOTICE : null };
  },
};
