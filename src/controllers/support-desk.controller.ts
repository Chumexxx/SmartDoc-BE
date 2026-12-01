import type { CtxOf, ResOf } from '../routes/define-route.js';
import { audit } from '../services/audit.service.js';
import { supportDeskService as desk } from '../services/support-desk.service.js';
import { supportMetricsService } from '../services/support-metrics.service.js';
import {
  toCannedDto,
  type createCanned,
  type deleteCanned,
  type deskAgents,
  type deskBulk,
  type deskMerge,
  type deskMetrics,
  type deskNote,
  type deskQueue,
  type deskReply,
  type deskTicket,
  type deskUpdate,
  type listCanned,
  type renderCanned,
  type updateCanned,
} from '../dtos/support.dto.js';

/** The support desk (SmartDoc admins). Every action is audited with ids only, never message or note text. */
export const supportDeskController = {
  queue: ({ auth, query }: CtxOf<typeof deskQueue>): Promise<ResOf<typeof deskQueue>> => desk.queue(auth.userId, query),

  async ticket({ params, req }: CtxOf<typeof deskTicket>): Promise<ResOf<typeof deskTicket>> {
    await desk.load(params.id);
    await audit(req, { action: 'admin.support.view', resourceType: 'support_ticket', resourceId: params.id });
    return desk.detail(params.id);
  },

  async reply({ auth, params, body, req }: CtxOf<typeof deskReply>): Promise<ResOf<typeof deskReply>> {
    const t = await desk.load(params.id);
    await desk.reply(t, auth.userId, body.body, body);
    await audit(req, { action: 'admin.support.reply', resourceType: 'support_ticket', resourceId: t.id, metadata: { status: body.status ?? 'WAITING_ON_USER', canned: !!body.cannedReplyId } });
    return desk.detail(t.id);
  },

  async update({ params, body, req }: CtxOf<typeof deskUpdate>): Promise<ResOf<typeof deskUpdate>> {
    const t = await desk.load(params.id);
    await desk.update(t, body);
    await audit(req, { action: 'admin.support.update', resourceType: 'support_ticket', resourceId: t.id, metadata: { ...body, from: { status: t.status, priority: t.priority, category: t.category, assignedToId: t.assignedToId } } });
    return desk.detail(t.id);
  },

  async note({ auth, params, body, req }: CtxOf<typeof deskNote>): Promise<ResOf<typeof deskNote>> {
    const t = await desk.load(params.id);
    const n = await desk.addNote(t.id, auth.userId, body.body);
    await audit(req, { action: 'admin.support.note', resourceType: 'support_ticket', resourceId: t.id, metadata: { noteId: n.id } });
    return desk.detail(t.id);
  },

  async merge({ auth, params, body, req }: CtxOf<typeof deskMerge>): Promise<ResOf<typeof deskMerge>> {
    const r = await desk.merge(params.id, body.intoReference, auth.userId);
    await audit(req, { action: 'admin.support.merge', resourceType: 'support_ticket', resourceId: params.id, metadata: { into: r.survivor.id, messagesMoved: r.messagesMoved } });
    return { survivorId: r.survivor.id, messagesMoved: r.messagesMoved };
  },

  async bulk({ body, req }: CtxOf<typeof deskBulk>): Promise<ResOf<typeof deskBulk>> {
    const r = await desk.bulk(body);
    await audit(req, { action: 'admin.support.bulk', resourceType: 'support_ticket', metadata: { action: body.action, updated: r.updated, skipped: r.skipped.length } });
    return r;
  },

  agents: (): Promise<ResOf<typeof deskAgents>> => desk.agents(),

  async cannedList({ query }: CtxOf<typeof listCanned>): Promise<ResOf<typeof listCanned>> {
    return { placeholders: ['first_name', 'reference', 'agent_name'], items: (await desk.cannedReplies(query)).map(toCannedDto) };
  },

  async cannedCreate({ auth, body, req }: CtxOf<typeof createCanned>): Promise<ResOf<typeof createCanned>> {
    const c = await desk.createCanned(auth.userId, body);
    await audit(req, { action: 'admin.support.canned.create', resourceType: 'support_canned_reply', resourceId: c.id });
    return toCannedDto(c);
  },

  async cannedUpdate({ params, body, req }: CtxOf<typeof updateCanned>): Promise<ResOf<typeof updateCanned>> {
    const c = await desk.updateCanned(params.id, body);
    await audit(req, { action: 'admin.support.canned.update', resourceType: 'support_canned_reply', resourceId: c.id });
    return toCannedDto(c);
  },

  async cannedDelete({ params, req }: CtxOf<typeof deleteCanned>): Promise<ResOf<typeof deleteCanned>> {
    await desk.deleteCanned(params.id);
    await audit(req, { action: 'admin.support.canned.delete', resourceType: 'support_canned_reply', resourceId: params.id });
    return { ok: true };
  },

  cannedRender: ({ auth, params, body }: CtxOf<typeof renderCanned>): Promise<ResOf<typeof renderCanned>> => desk.renderCanned(params.id, body.ticketId, auth.userId),

  metrics: ({ query }: CtxOf<typeof deskMetrics>): Promise<ResOf<typeof deskMetrics>> => supportMetricsService.metrics(query),
};
