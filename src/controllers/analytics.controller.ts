import type { CtxOf, ResOf } from '../routes/define-route.js';
import { sendCsv, toCsv } from '../utils/csv.js';
import { audit } from '../services/audit.service.js';
import { analyticsService as svc } from '../services/analytics.service.js';
import type {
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

export const analyticsController = {
  overview: ({ query }: CtxOf<typeof overviewContract>): Promise<ResOf<typeof overviewContract>> => svc.overview(query),
  clinical: ({ query }: CtxOf<typeof clinicalContract>): Promise<ResOf<typeof clinicalContract>> => svc.clinical(query),
  operations: ({ query }: CtxOf<typeof operationsContract>): Promise<ResOf<typeof operationsContract>> => svc.operations(query),
  funnel: ({ query }: CtxOf<typeof funnelContract>): Promise<ResOf<typeof funnelContract>> => svc.funnel(query),
  geography: ({ query }: CtxOf<typeof geographyContract>): Promise<ResOf<typeof geographyContract>> => svc.geography(query),
  leaderboards: ({ query }: CtxOf<typeof leaderboardsContract>): Promise<ResOf<typeof leaderboardsContract>> => svc.leaderboards(query),
  revenue: ({ query }: CtxOf<typeof revenueContract>): Promise<ResOf<typeof revenueContract>> => svc.revenue(query),
  attention: (): Promise<ResOf<typeof attentionContract>> => svc.attention(),

  /** Any table as CSV. The export is audited. */
  async export({ query, req, res }: CtxOf<typeof exportContract>) {
    const { range: r, rows } = await svc.exportTable(query);
    await audit(req, { action: 'admin.analytics.export', resourceType: 'analytics', metadata: { table: query.table, from: r.fromDate, to: r.toDate, rows: rows.length } });
    sendCsv(res, `smartdoc-${query.table}-${r.fromDate}-to-${r.toDate}.csv`, toCsv(rows));
  },
};
