import type { CtxOf } from '../models/handler-context.model.js';
import { sendCsv } from '../utils/csv.js';
import { auditTrailService as svc } from '../services/audit.service.js';
import type { exportAudit, searchAudit, verifyAudit } from '../dtos/audit.dto.js';

export const auditController = {
  search: ({ meta, query }: CtxOf<typeof searchAudit>) => svc.search(meta, query),
  verify: ({ meta }: CtxOf<typeof verifyAudit>) => svc.verify(meta),
  export: async ({ meta, query, res }: CtxOf<typeof exportAudit>) => {
    const { filename, csv } = await svc.exportCsv(meta, query);
    sendCsv(res, filename, csv);
  },
};
