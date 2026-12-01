import type { CtxOf } from '../models/handler-context.model.js';
import { sendCsv } from '../utils/csv.js';
import { analyticsService as svc } from '../services/analytics.service.js';
import type { clinicalContract, exportContract, funnelContract, geographyContract, leaderboardsContract, operationsContract, overviewContract, revenueContract } from '../dtos/analytics.dto.js';

/** Platform analytics (aggregates only). */
export const analyticsController = {
  overview: ({ query }: CtxOf<typeof overviewContract>) => svc.overview(query),
  clinical: ({ query }: CtxOf<typeof clinicalContract>) => svc.clinical(query),
  operations: ({ query }: CtxOf<typeof operationsContract>) => svc.operations(query),
  funnel: ({ query }: CtxOf<typeof funnelContract>) => svc.funnel(query),
  geography: ({ query }: CtxOf<typeof geographyContract>) => svc.geography(query),
  leaderboards: ({ query }: CtxOf<typeof leaderboardsContract>) => svc.leaderboards(query),
  revenue: ({ query }: CtxOf<typeof revenueContract>) => svc.revenue(query),
  attention: () => svc.attention(),
  export: async ({ meta, query, res }: CtxOf<typeof exportContract>) => {
    const { filename, csv } = await svc.exportCsv(meta, query);
    sendCsv(res, filename, csv);
  },
};
