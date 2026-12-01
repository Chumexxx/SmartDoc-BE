import type { CtxOf, ResOf } from '../routes/define-route.js';
import { sendCsv } from '../utils/csv.js';
import { audit, queryAudit, verifyChain } from '../services/audit.service.js';
import { auditCsv, type exportAudit, type searchAudit, type verifyAudit } from '../dtos/audit.dto.js';

/** The platform audit trail for SmartDoc admins. Reading, verifying and exporting it are themselves audited. */
export const auditController = {
  async search({ query, req }: CtxOf<typeof searchAudit>): Promise<ResOf<typeof searchAudit>> {
    const result = await queryAudit(query);
    await audit(req, { action: 'admin.audit.read', resourceType: 'audit', metadata: { filters: { ...query } } });
    return result;
  },

  async verify({ req }: CtxOf<typeof verifyAudit>): Promise<ResOf<typeof verifyAudit>> {
    const report = await verifyChain();
    await audit(req, { action: 'admin.audit.verify', resourceType: 'audit', metadata: { ok: report.ok, checked: report.checked, firstBrokenId: report.firstBrokenId } });
    return { ...report, verifiedAt: new Date().toISOString() };
  },

  async export({ query, req, res }: CtxOf<typeof exportAudit>) {
    const { items, total } = await queryAudit({ ...query, page: 1, pageSize: 10_000 });
    await audit(req, { action: 'admin.audit.export', resourceType: 'audit', metadata: { filters: { ...query }, rows: items.length, total } });
    sendCsv(res, `smartdoc-audit-${new Date().toISOString().slice(0, 10)}.csv`, auditCsv(items));
  },
};
