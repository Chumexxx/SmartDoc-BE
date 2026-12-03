import type { CtxOf } from '../models/handler-context.model.js';
import { adminService as svc } from '../services/admin.service.js';
import type {
  addUserNote,
  closeHospitalByAdmin,
  deleteUser,
  demoteUser,
  listHospitals,
  promoteUser,
  resetUserMfa,
  searchUsers,
  setUserStatus,
  signOutUser,
  userDetail,
  userOverview,
  verifyDoctorLicence,
  verifyHospital,
} from '../dtos/admin.dto.js';

/** Platform admin console: hands each request to the admin service. */
export const adminController = {
  stats: () => svc.stats(),
  searchUsers: ({ query }: CtxOf<typeof searchUsers>) => svc.searchUsers(query),
  userDetail: ({ meta, params }: CtxOf<typeof userDetail>) => svc.userDetail(meta, params.id),
  userOverview: ({ meta, params }: CtxOf<typeof userOverview>) => svc.userOverview(meta, params.id),
  setStatus: ({ auth, meta, params, body }: CtxOf<typeof setUserStatus>) => svc.setStatus(auth, meta, params.id, body),
  resetMfa: ({ auth, meta, params, body }: CtxOf<typeof resetUserMfa>) => svc.resetMfa(auth, meta, params.id, body.reason),
  deleteUser: ({ auth, meta, params, body }: CtxOf<typeof deleteUser>) => svc.deleteUser(auth, meta, params.id, body),
  promote: ({ auth, meta, params, body }: CtxOf<typeof promoteUser>) => svc.promote(auth, meta, params.id, body.reason),
  demote: ({ auth, meta, params, body }: CtxOf<typeof demoteUser>) => svc.demote(auth, meta, params.id, body.reason),
  addNote: ({ auth, meta, params, body }: CtxOf<typeof addUserNote>) => svc.addNote(auth, meta, params.id, body.body),
  signOut: ({ auth, meta, params, body }: CtxOf<typeof signOutUser>) => svc.signOut(auth, meta, params.id, body.reason),
  hospitals: ({ query }: CtxOf<typeof listHospitals>) => svc.hospitals(query),
  verifyHospital: ({ meta, params, body }: CtxOf<typeof verifyHospital>) => svc.verifyHospital(meta, params.id, body),
  pendingDoctors: () => svc.pendingDoctors(),
  verifyDoctor: ({ auth, meta, params, body }: CtxOf<typeof verifyDoctorLicence>) => svc.verifyDoctor(auth, meta, params.id, body),
  closeHospital: ({ auth, meta, params, body }: CtxOf<typeof closeHospitalByAdmin>) => svc.closeHospital(auth, meta, params.id, body),
};
