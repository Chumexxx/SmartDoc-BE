import type { CtxOf } from '../models/handler-context.model.js';
import { supportDeskService as desk } from '../services/support-desk.service.js';
import { supportMetricsService } from '../services/support-metrics.service.js';
import type { createCanned, deleteCanned, deskBulk, deskMerge, deskMetrics, deskNote, deskQueue, deskReply, deskTicket, deskUpdate, listCanned, renderCanned, updateCanned } from '../dtos/support.dto.js';

/** The support desk (SmartDoc admins). */
export const supportDeskController = {
  queue: ({ auth, query }: CtxOf<typeof deskQueue>) => desk.queue(auth.userId, query),
  ticket: ({ meta, params }: CtxOf<typeof deskTicket>) => desk.ticket(meta, params.id),
  reply: ({ auth, meta, params, body }: CtxOf<typeof deskReply>) => desk.reply(meta, auth.userId, params.id, body),
  update: ({ meta, params, body }: CtxOf<typeof deskUpdate>) => desk.update(meta, params.id, body),
  note: ({ auth, meta, params, body }: CtxOf<typeof deskNote>) => desk.note(meta, auth.userId, params.id, body.body),
  merge: ({ auth, meta, params, body }: CtxOf<typeof deskMerge>) => desk.merge(meta, auth.userId, params.id, body.intoReference),
  bulk: ({ meta, body }: CtxOf<typeof deskBulk>) => desk.bulk(meta, body),
  agents: () => desk.agents(),
  metrics: ({ query }: CtxOf<typeof deskMetrics>) => supportMetricsService.metrics(query),

  cannedList: ({ query }: CtxOf<typeof listCanned>) => desk.cannedReplies(query),
  cannedCreate: ({ auth, meta, body }: CtxOf<typeof createCanned>) => desk.cannedCreate(meta, auth.userId, body),
  cannedUpdate: ({ meta, params, body }: CtxOf<typeof updateCanned>) => desk.cannedUpdate(meta, params.id, body),
  cannedDelete: ({ meta, params }: CtxOf<typeof deleteCanned>) => desk.cannedDelete(meta, params.id),
  cannedRender: ({ auth, params, body }: CtxOf<typeof renderCanned>) => desk.renderCanned(params.id, body.ticketId, auth.userId),
};
