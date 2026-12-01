import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { auditController as c } from '../controllers/audit.controller.js';
import { exportAudit, searchAudit, verifyAudit } from '../dtos/audit.dto.js';

/** Platform audit trail (SmartDoc admins). Hospital-scoped trails live under /hospitals/:id/audit. */
export const auditRouter = Router();
const M = '/admin';
const base = { tags: ['Admin'], admin: true as const, permissions: ['admin:audit:read' as const] };

defineRoute(auditRouter, M, {
  ...base,
  ...searchAudit,
  method: 'get',
  path: '/audit',
  summary: 'Audit log: who did what, to whose record, when and from where. Reading it is itself audited.',
  handler: c.search,
});

defineRoute(auditRouter, M, {
  ...base,
  ...verifyAudit,
  method: 'get',
  path: '/audit/verify',
  summary: 'Recompute the audit hash chain and report whether any entry was altered, inserted or removed',
  handler: c.verify,
});

defineRoute(auditRouter, M, {
  ...base,
  ...exportAudit,
  method: 'get',
  path: '/audit/export',
  summary: 'Download matching audit entries as CSV (up to 10,000 rows)',
  handler: c.export,
});
