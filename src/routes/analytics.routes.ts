import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { analyticsController as c } from '../controllers/analytics.controller.js';
import {
  attentionContract,
  clinicalContract,
  exportContract,
  funnelContract,
  geographyContract,
  leaderboardsContract,
  operationsContract,
  overviewContract,
  revenueContract,
} from '../dtos/analytics.dto.js';

/**
 * Platform analytics for administrators: aggregates only, never clinical content. One period engine (period, compare,
 * groupBy, Africa/Lagos time) drives every section, so all screens agree.
 */
export const analyticsRouter = Router();
const M = '/admin';
const base = { tags: ['Admin analytics'], admin: true as const, permissions: ['admin:stats:read' as const] };

defineRoute(analyticsRouter, M, {
  ...base,
  ...overviewContract,
  method: 'get',
  path: '/analytics/overview',
  summary: 'Headline KPIs with comparison and a time series',
  handler: c.overview,
});

defineRoute(analyticsRouter, M, {
  ...base,
  ...clinicalContract,
  method: 'get',
  path: '/analytics/clinical',
  summary: 'Triage mix, red flags, languages, channels and a weekday × hour demand heatmap',
  handler: c.clinical,
});

defineRoute(analyticsRouter, M, {
  ...base,
  ...operationsContract,
  method: 'get',
  path: '/analytics/operations',
  summary: 'Doctor response times (p50/p90), SLA compliance and escalation by triage level, plus the live queue',
  handler: c.operations,
});

defineRoute(analyticsRouter, M, {
  ...base,
  ...funnelContract,
  method: 'get',
  path: '/analytics/funnel',
  summary: 'Patient journey funnel for the cohort that signed up in the period',
  handler: c.funnel,
});

defineRoute(analyticsRouter, M, {
  ...base,
  ...geographyContract,
  method: 'get',
  path: '/analytics/geography',
  summary: 'Demand and supply by state: patients, consultations, hospitals and on-duty doctors',
  handler: c.geography,
});

defineRoute(analyticsRouter, M, {
  ...base,
  ...leaderboardsContract,
  method: 'get',
  path: '/analytics/leaderboards',
  summary: 'Hospital and doctor performance tables',
  handler: c.leaderboards,
});

defineRoute(analyticsRouter, M, {
  ...base,
  ...revenueContract,
  method: 'get',
  path: '/analytics/revenue',
  summary: 'Consultation fees collected, failures and emergency waivers',
  handler: c.revenue,
});

defineRoute(analyticsRouter, M, {
  ...base,
  ...exportContract,
  method: 'get',
  path: '/analytics/export',
  summary: 'Download one analytics table as CSV (the export is audited)',
  handler: c.export,
});

defineRoute(analyticsRouter, M, {
  ...base,
  ...attentionContract,
  method: 'get',
  path: '/attention',
  summary: 'Work queue for administrators, oldest first, with ageing badges against the admin SLAs',
  handler: c.attention,
});
