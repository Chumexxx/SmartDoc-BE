import type { CtxOf, PublicCtxOf } from '../models/handler-context.model.js';
import { facilityRegistryService as svc } from '../services/facility-registry.service.js';
import type { importRegistry, registryStats, searchFacilities } from '../dtos/facility-registry.dto.js';

/** The national health facility registry: public search for registration, import and stats for admins. */
export const facilityRegistryController = {
  search: ({ query }: PublicCtxOf<typeof searchFacilities>) => svc.search(query.q, query.state, query.limit),
  import: ({ meta, req }: CtxOf<typeof importRegistry>) => svc.importFile(meta, req.file),
  stats: (_ctx: CtxOf<typeof registryStats>) => svc.stats(),
};
