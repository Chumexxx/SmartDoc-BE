import type { CtxOf, ResOf } from '../routes/define-route.js';
import { audit } from '../services/audit.service.js';
import { adminService as svc } from '../services/admin.service.js';
import {
  toAdminUserDto,
  toNoteDto,
  type addUserNote,
  type closeHospitalByAdmin,
  type deleteUser,
  type demoteUser,
  type listHospitals,
  type pendingDoctors,
  type promoteUser,
  type resetUserMfa,
  type searchUsers,
  type setUserStatus,
  type signOutUser,
  type statsContract,
  type userDetail,
  type verifyDoctorLicence,
  type verifyHospital,
} from '../dtos/admin.dto.js';

/** HTTP layer for the platform admin console. Every action carries a reason, recorded in the audit trail. */
export const adminController = {
  stats: (): Promise<ResOf<typeof statsContract>> => svc.stats(),

  async searchUsers({ query }: CtxOf<typeof searchUsers>): Promise<ResOf<typeof searchUsers>> {
    const [items, total] = await svc.searchUsers(query);
    return { total, items: items.map(toAdminUserDto) };
  },

  async setStatus({ auth, params, body, req }: CtxOf<typeof setUserStatus>): Promise<ResOf<typeof setUserStatus>> {
    await svc.setStatus(auth, params.id, body.status);
    await audit(req, { action: `admin.user.${body.status.toLowerCase()}`, resourceType: 'user', resourceId: params.id, metadata: { reason: body.reason } });
    return { ok: true };
  },

  async resetMfa({ auth, params, body, req }: CtxOf<typeof resetUserMfa>): Promise<ResOf<typeof resetUserMfa>> {
    await svc.resetMfa(auth, params.id);
    await audit(req, { action: 'admin.user.reset_mfa', resourceType: 'user', resourceId: params.id, metadata: { reason: body.reason } });
    return { ok: true };
  },

  async deleteUser({ auth, params, body, req }: CtxOf<typeof deleteUser>): Promise<ResOf<typeof deleteUser>> {
    const { user, result } = await svc.deleteUser(auth, params.id, body.closeHospitals);
    await audit(req, { action: 'admin.user.delete', resourceType: 'user', resourceId: user.id, metadata: { reason: body.reason, previousRole: user.role, ...result } });
    return { ok: true };
  },

  async promote({ auth, params, body, req }: CtxOf<typeof promoteUser>): Promise<ResOf<typeof promoteUser>> {
    const user = await svc.promote(auth, params.id);
    await audit(req, { action: 'admin.user.promote', resourceType: 'user', resourceId: user.id, metadata: { reason: body.reason, fromRole: user.role } });
    return { ok: true };
  },

  async demote({ auth, params, body, req }: CtxOf<typeof demoteUser>): Promise<ResOf<typeof demoteUser>> {
    const restored = await svc.demote(auth, params.id);
    await audit(req, { action: 'admin.user.demote', resourceType: 'user', resourceId: params.id, metadata: { reason: body.reason, toRole: restored } });
    return { ok: true };
  },

  async userDetail({ params, req }: CtxOf<typeof userDetail>): Promise<ResOf<typeof userDetail>> {
    const { u, asPatient, asDoctor, rx, payments, sessions, activity, notes } = await svc.userDetail(params.id);
    await audit(req, { action: 'admin.user.view', resourceType: 'user', resourceId: u.id });
    return {
      ...toAdminUserDto(u),
      phone: u.phone,
      emailVerified: !!u.emailVerifiedAt,
      doctor: u.doctorProfile
        ? { mdcnLicenseNumber: u.doctorProfile.mdcnLicenseNumber, specialty: u.doctorProfile.specialty, verificationStatus: u.doctorProfile.verificationStatus, onDuty: u.doctorProfile.onDuty }
        : null,
      memberships: u.memberships.map((m) => ({ hospitalId: m.hospitalId, hospital: m.hospital.name, role: m.role, active: m.active })),
      counts: { consultationsAsPatient: asPatient, consultationsAsDoctor: asDoctor, prescriptionsIssued: rx, payments },
      sessions: sessions.map((s) => ({ id: s.id, userAgent: s.userAgent, ip: s.ip, startedAt: s.createdAt.toISOString(), expiresAt: s.expiresAt.toISOString() })),
      recentActivity: activity.map((a) => ({ id: a.id.toString(), action: a.action, resourceType: a.resourceType, ip: a.ip, at: a.createdAt.toISOString() })),
      notes: notes.map(toNoteDto),
    };
  },

  async addNote({ auth, params, body, req }: CtxOf<typeof addUserNote>): Promise<ResOf<typeof addUserNote>> {
    const note = await svc.addNote(auth.userId, params.id, body.body);
    await audit(req, { action: 'admin.user.note', resourceType: 'user', resourceId: params.id, metadata: { noteId: note.id } });
    return toNoteDto(note);
  },

  async signOut({ auth, params, body, req }: CtxOf<typeof signOutUser>): Promise<ResOf<typeof signOutUser>> {
    const sessionsEnded = await svc.signOut(auth, params.id);
    await audit(req, { action: 'admin.user.sign_out', resourceType: 'user', resourceId: params.id, metadata: { reason: body.reason, sessionsEnded } });
    return { ok: true, sessionsEnded };
  },

  async hospitals({ query }: CtxOf<typeof listHospitals>): Promise<ResOf<typeof listHospitals>> {
    return (await svc.hospitals(query.status, query)).map((h) => ({
      id: h.id,
      name: h.name,
      registrationNumber: h.registrationNumber,
      email: h.email,
      state: h.state,
      verificationStatus: h.verificationStatus,
      documentIds: h.documents.map((d) => d.id),
      createdAt: h.createdAt.toISOString(),
    }));
  },

  async verifyHospital({ params, body, req }: CtxOf<typeof verifyHospital>): Promise<ResOf<typeof verifyHospital>> {
    await svc.verifyHospital(params.id, body.decision, body.note);
    await audit(req, { action: 'admin.hospital.verification', resourceType: 'hospital', resourceId: params.id, metadata: { decision: body.decision, note: body.note } });
    return { ok: true };
  },

  async pendingDoctors(): Promise<ResOf<typeof pendingDoctors>> {
    return (await svc.pendingDoctors()).map((d) => ({
      userId: d.userId,
      firstName: d.user.firstName,
      lastName: d.user.lastName,
      email: d.user.email,
      mdcnLicenseNumber: d.mdcnLicenseNumber,
      specialty: d.specialty,
      hospitals: d.user.memberships.map((m) => m.hospital.name),
    }));
  },

  async verifyDoctor({ auth, params, body, req }: CtxOf<typeof verifyDoctorLicence>): Promise<ResOf<typeof verifyDoctorLicence>> {
    await svc.verifyDoctor(auth.userId, params.id, body.decision);
    await audit(req, { action: 'admin.doctor.verification', resourceType: 'doctor', resourceId: params.id, metadata: { decision: body.decision, note: body.note } });
    return { ok: true };
  },

  async closeHospital({ auth, params, body, req }: CtxOf<typeof closeHospitalByAdmin>): Promise<ResOf<typeof closeHospitalByAdmin>> {
    const r = await svc.closeHospital(auth.userId, params.id, body.reason);
    await audit(req, { action: 'admin.hospital.close', resourceType: 'hospital', resourceId: params.id, metadata: { reason: body.reason, ...r } });
    return { ok: true, ...r };
  },
};
