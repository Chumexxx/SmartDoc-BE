import type { CtxOf, PublicCtxOf } from '../models/handler-context.model.js';
import { supportService as svc } from '../services/support.service.js';
import type { contactForm, emergencyCheck, myTicket, myTickets, openTicket, publicReply, publicTicket, rateTicket, replyToTicket, resolveTicket, supportContext, uploadSupportFile } from '../dtos/support.dto.js';

/** The private link carries its token in the URL fragment; the page sends it in this header (never logged). */
const supportToken = (req: { header(name: string): string | undefined }) => req.header('x-support-token') ?? '';

/** Contact & support for requesters: signed-in users (any role), and the public contact form with its private link. */
export const supportController = {
  info: () => svc.info(),
  check: ({ body }: PublicCtxOf<typeof emergencyCheck>) => svc.emergencyCheck(body.text),
  context: ({ auth }: CtxOf<typeof supportContext>) => svc.recentContext(auth.userId),
  upload: ({ auth, req }: CtxOf<typeof uploadSupportFile>) => svc.uploadAttachment(auth.userId, req.file),

  list: ({ auth, query }: CtxOf<typeof myTickets>) => svc.listMine(auth.userId, query.status),
  open: ({ auth, meta, body }: CtxOf<typeof openTicket>) => svc.open(meta, auth.userId, body),
  get: ({ auth, params }: CtxOf<typeof myTicket>) => svc.view(auth.userId, params.id),
  reply: ({ auth, meta, params, body }: CtxOf<typeof replyToTicket>) => svc.reply(meta, auth.userId, params.id, body.body, body.attachmentIds),
  resolve: ({ auth, meta, params }: CtxOf<typeof resolveTicket>) => svc.resolve(meta, auth.userId, params.id),
  rate: ({ auth, meta, params, body }: CtxOf<typeof rateTicket>) => svc.rate(meta, auth.userId, params.id, body.rating, body.comment),

  contact: ({ meta, body }: PublicCtxOf<typeof contactForm>) => svc.contact(meta, body),
  publicGet: ({ params, req }: PublicCtxOf<typeof publicTicket>) => svc.publicView(params.reference, supportToken(req)),
  publicReply: ({ params, body, req }: PublicCtxOf<typeof publicReply>) => svc.publicReply(params.reference, supportToken(req), body.body),
};
