import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { supportDeskController as c } from '../controllers/support-desk.controller.js';
import { createCanned, deleteCanned, deskAgents, deskBulk, deskMerge, deskMetrics, deskNote, deskQueue, deskReply, deskTicket, deskUpdate, listCanned, renderCanned, updateCanned } from '../dtos/support.dto.js';

/** The support desk for SmartDoc administrators. */
export const supportDeskRouter = Router();
const M = '/admin/support';
const base = { tags: ['Admin support'], admin: true as const, permissions: ['admin:support:manage' as const] };

defineRoute(supportDeskRouter, M, {
  ...base,
  ...deskMetrics,
  method: 'get',
  path: '/metrics',
  summary: 'Support desk performance: volume, response and resolution times (p50/p90), SLA, reopen rate, satisfaction, by category and agent, backlog age',
  handler: c.metrics,
});

defineRoute(supportDeskRouter, M, {
  ...base,
  ...deskQueue,
  method: 'get',
  path: '/tickets',
  summary: 'Support queue with views, filters, SLA badges and counts per view',
  handler: c.queue,
});

defineRoute(supportDeskRouter, M, {
  ...base,
  ...deskBulk,
  method: 'post',
  path: '/tickets/bulk',
  summary: 'Assign, prioritise or close up to 100 tickets at once',
  handler: c.bulk,
});

defineRoute(supportDeskRouter, M, {
  ...base,
  ...deskTicket,
  method: 'get',
  path: '/tickets/:id',
  summary: 'A ticket with the conversation, internal notes, requester account, linked references and history',
  handler: c.ticket,
});

defineRoute(supportDeskRouter, M, {
  ...base,
  ...deskReply,
  method: 'post',
  path: '/tickets/:id/reply',
  summary: 'Reply to the requester (they’re notified in the app and by email, without the message text). Sets the status (default: waiting on the requester).',
  handler: c.reply,
});

defineRoute(supportDeskRouter, M, {
  ...base,
  ...deskUpdate,
  method: 'patch',
  path: '/tickets/:id',
  summary: 'Change status, priority, category or assignee',
  handler: c.update,
});

defineRoute(supportDeskRouter, M, {
  ...base,
  ...deskNote,
  method: 'post',
  path: '/tickets/:id/notes',
  summary: 'Add an internal note (staff only; never shown to the requester)',
  handler: c.note,
});

defineRoute(supportDeskRouter, M, {
  ...base,
  ...deskMerge,
  method: 'post',
  path: '/tickets/:id/merge',
  summary: 'Merge this ticket (a duplicate) into another open ticket from the same person',
  handler: c.merge,
});

defineRoute(supportDeskRouter, M, {
  ...base,
  ...deskAgents,
  method: 'get',
  path: '/agents',
  summary: 'People who can be assigned tickets, with their open load',
  handler: c.agents,
});

defineRoute(supportDeskRouter, M, {
  ...base,
  ...listCanned,
  method: 'get',
  path: '/canned-replies',
  summary: 'Saved replies (most used first). Placeholders: {{first_name}}, {{reference}}, {{agent_name}}',
  handler: c.cannedList,
});

defineRoute(supportDeskRouter, M, {
  ...base,
  ...createCanned,
  method: 'post',
  path: '/canned-replies',
  status: 201,
  summary: 'Save a reply for reuse',
  handler: c.cannedCreate,
});

defineRoute(supportDeskRouter, M, {
  ...base,
  ...updateCanned,
  method: 'patch',
  path: '/canned-replies/:id',
  summary: 'Edit a saved reply',
  handler: c.cannedUpdate,
});

defineRoute(supportDeskRouter, M, {
  ...base,
  ...deleteCanned,
  method: 'delete',
  path: '/canned-replies/:id',
  summary: 'Delete a saved reply',
  handler: c.cannedDelete,
});

defineRoute(supportDeskRouter, M, {
  ...base,
  ...renderCanned,
  method: 'post',
  path: '/canned-replies/:id/render',
  summary: 'Fill a saved reply’s placeholders for a ticket',
  handler: c.cannedRender,
});
