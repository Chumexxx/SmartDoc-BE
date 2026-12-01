import type { CtxOf, PublicCtxOf } from '../models/handler-context.model.js';
import { hospitalsService as svc } from '../services/hospitals.service.js';
import type {
  cancelInvite,
  closeHospitalContract,
  createInviteContract,
  dashboardContract,
  getHospital,
  hospitalAudit,
  hospitalEncounters,
  hospitalPatients,
  importInvites,
  listInvites,
  listMembers,
  revokeMember,
  searchHospitals,
  updateHospital,
  uploadDocument,
  verifyDoctor,
} from '../dtos/hospitals.dto.js';

/** Hospitals: the public directory, and the console for each hospital's administrators. */
export const hospitalsController = {
  search: ({ query }: PublicCtxOf<typeof searchHospitals>) => svc.search(query),
  get: ({ auth, params }: CtxOf<typeof getHospital>) => svc.get(auth, params.hospitalId),
  update: ({ auth, meta, params, body }: CtxOf<typeof updateHospital>) => svc.update(auth, meta, params.hospitalId, body),
  uploadDocument: ({ auth, meta, params, req }: CtxOf<typeof uploadDocument>) => svc.uploadDocument(auth, meta, params.hospitalId, req.file),
  close: ({ auth, meta, params, body }: CtxOf<typeof closeHospitalContract>) => svc.close(auth, meta, params.hospitalId, body),

  members: ({ auth, params, query }: CtxOf<typeof listMembers>) => svc.members(auth, params.hospitalId, query),
  revoke: ({ auth, meta, params, body }: CtxOf<typeof revokeMember>) => svc.revoke(auth, meta, params.hospitalId, params.userId, body.reason),
  verifyDoctor: ({ auth, meta, params, body }: CtxOf<typeof verifyDoctor>) => svc.verifyDoctor(auth, meta, params.hospitalId, params.userId, body),

  invites: ({ auth, params }: CtxOf<typeof listInvites>) => svc.invites(auth, params.hospitalId),
  invite: ({ auth, meta, params, body }: CtxOf<typeof createInviteContract>) => svc.invite(auth, meta, params.hospitalId, body),
  importInvites: ({ auth, meta, params, req }: CtxOf<typeof importInvites>) => svc.importInvites(auth, meta, params.hospitalId, req.file),
  cancelInvite: ({ auth, meta, params }: CtxOf<typeof cancelInvite>) => svc.cancelInvite(auth, meta, params.hospitalId, params.inviteId),

  dashboard: ({ auth, params }: CtxOf<typeof dashboardContract>) => svc.dashboard(auth, params.hospitalId),
  encounters: ({ auth, meta, params, query }: CtxOf<typeof hospitalEncounters>) => svc.encounters(auth, meta, params.hospitalId, query),
  patients: ({ auth, meta, params, query }: CtxOf<typeof hospitalPatients>) => svc.patients(auth, meta, params.hospitalId, query),
  audit: ({ auth, meta, params, query }: CtxOf<typeof hospitalAudit>) => svc.audit(auth, meta, params.hospitalId, query),
};
