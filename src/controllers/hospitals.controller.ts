import type { CtxOf, PublicCtxOf, ResOf } from '../routes/define-route.js';
import { audit } from '../services/audit.service.js';
import { ageFrom } from '../dtos/patients.dto.js';
import { toEncounterSummary } from '../dtos/encounters.dto.js';
import { hospitalsService as svc } from '../services/hospitals.service.js';
import {
  toHospitalCard,
  toHospitalDetail,
  type cancelInvite,
  type closeHospitalContract,
  type createInviteContract,
  type dashboardContract,
  type getHospital,
  type hospitalAudit,
  type hospitalEncounters,
  type hospitalPatients,
  type importInvites,
  type listInvites,
  type listMembers,
  type revokeMember,
  type searchHospitals,
  type updateHospital,
  type uploadDocument,
  type verifyDoctor,
} from '../dtos/hospitals.dto.js';

export const hospitalsController = {
  search: async ({ query }: PublicCtxOf<typeof searchHospitals>): Promise<ResOf<typeof searchHospitals>> => (await svc.search(query)).map(toHospitalCard),

  get: async ({ auth, params }: CtxOf<typeof getHospital>): Promise<ResOf<typeof getHospital>> => toHospitalDetail(await svc.get(auth, params.hospitalId)),

  async update({ auth, params, body, req }: CtxOf<typeof updateHospital>): Promise<ResOf<typeof updateHospital>> {
    const h = await svc.update(auth, params.hospitalId, body);
    await audit(req, { action: 'hospital.update', resourceType: 'hospital', resourceId: h.id, metadata: { fields: Object.keys(body) } });
    return toHospitalDetail(h);
  },

  async uploadDocument({ auth, params, req }: CtxOf<typeof uploadDocument>): Promise<ResOf<typeof uploadDocument>> {
    const a = await svc.uploadDocument(auth, params.hospitalId, req.file);
    await audit(req, { action: 'hospital.document.upload', resourceType: 'attachment', resourceId: a.id });
    return { id: a.id };
  },

  async members({ auth, params, query }: CtxOf<typeof listMembers>): Promise<ResOf<typeof listMembers>> {
    return (await svc.members(auth, params.hospitalId, query)).map((m) => ({
      userId: m.userId,
      firstName: m.user.firstName,
      lastName: m.user.lastName,
      email: m.user.email,
      role: m.role,
      active: m.active && m.user.status === 'ACTIVE',
      you: m.userId === auth.userId,
      joinedAt: m.joinedAt.toISOString(),
      endedAt: m.endedAt?.toISOString() ?? null,
      endedBy: m.endedBy,
      endReason: m.endReason,
      openConsultations: m.openConsultations,
      doctor: m.user.doctorProfile
        ? { mdcnLicenseNumber: m.user.doctorProfile.mdcnLicenseNumber, specialty: m.user.doctorProfile.specialty, verificationStatus: m.user.doctorProfile.verificationStatus, onDuty: m.user.doctorProfile.onDuty }
        : null,
    }));
  },

  async revoke({ auth, params, body, req }: CtxOf<typeof revokeMember>): Promise<ResOf<typeof revokeMember>> {
    const r = await svc.revoke(auth, params.hospitalId, params.userId, body.reason);
    await audit(req, { action: 'hospital.member.revoke', resourceType: 'user', resourceId: params.userId, metadata: { hospitalId: params.hospitalId, role: r.role, reason: body.reason, requeued: r.requeued } });
    return { ok: true, requeued: r.requeued };
  },

  async verifyDoctor({ auth, params, body, req }: CtxOf<typeof verifyDoctor>): Promise<ResOf<typeof verifyDoctor>> {
    await svc.verifyDoctor(auth, params.hospitalId, params.userId, body.decision);
    await audit(req, { action: 'doctor.verification', resourceType: 'doctor', resourceId: params.userId, metadata: { decision: body.decision, note: body.note } });
    return { ok: true };
  },

  async invites({ auth, params }: CtxOf<typeof listInvites>): Promise<ResOf<typeof listInvites>> {
    return (await svc.invites(auth, params.hospitalId)).map((i) => ({ id: i.id, email: i.email, firstName: i.firstName, lastName: i.lastName, role: i.role, status: i.status, createdAt: i.createdAt.toISOString() }));
  },

  async invite({ auth, params, body, req }: CtxOf<typeof createInviteContract>): Promise<ResOf<typeof createInviteContract>> {
    const invite = await svc.invite(auth, params.hospitalId, body);
    await audit(req, { action: 'invite.create', resourceType: 'invite', resourceId: invite.id, metadata: { role: body.role } });
    return { id: invite.id };
  },

  async importInvites({ auth, params, req }: CtxOf<typeof importInvites>): Promise<ResOf<typeof importInvites>> {
    const r = await svc.importInvites(auth, params.hospitalId, req.file);
    await audit(req, { action: 'invite.import', resourceType: 'hospital', resourceId: params.hospitalId, metadata: { invited: r.invited, skipped: r.skipped.length } });
    return r;
  },

  async cancelInvite({ auth, params, req }: CtxOf<typeof cancelInvite>) {
    await svc.cancelInvite(auth, params.hospitalId, params.inviteId);
    await audit(req, { action: 'invite.revoke', resourceType: 'invite', resourceId: params.inviteId });
  },

  dashboard: ({ auth, params }: CtxOf<typeof dashboardContract>): Promise<ResOf<typeof dashboardContract>> => svc.dashboard(auth, params.hospitalId),

  async encounters({ auth, params, query, req }: CtxOf<typeof hospitalEncounters>): Promise<ResOf<typeof hospitalEncounters>> {
    const rows = await svc.encounters(auth, params.hospitalId, query);
    await audit(req, { action: 'hospital.encounters.list', resourceType: 'hospital', resourceId: params.hospitalId, metadata: { count: rows.length } });
    return rows.map(toEncounterSummary);
  },

  async patients({ auth, params, query, req }: CtxOf<typeof hospitalPatients>): Promise<ResOf<typeof hospitalPatients>> {
    const consents = await svc.patients(auth, params.hospitalId, query);
    await audit(req, { action: 'hospital.patients.list', resourceType: 'hospital', resourceId: params.hospitalId, metadata: { count: consents.length } });
    return consents.map((c) => ({
      id: c.patient.id,
      firstName: c.patient.firstName,
      lastName: c.patient.lastName,
      ageYears: ageFrom(c.patient.patientProfile?.dateOfBirth),
      sex: c.patient.patientProfile?.sex ?? null,
      scope: c.scope,
      lastEncounterAt: c.patient.patientEncounters[0]?.createdAt.toISOString() ?? null,
      lastTriageLevel: c.patient.patientEncounters[0]?.triageLevel ?? null,
    }));
  },

  async audit({ auth, params, query, req }: CtxOf<typeof hospitalAudit>): Promise<ResOf<typeof hospitalAudit>> {
    const result = await svc.audit(auth, params.hospitalId, query);
    await audit(req, { action: 'hospital.audit.read', resourceType: 'hospital', resourceId: params.hospitalId });
    return result;
  },

  async close({ auth, params, body, req }: CtxOf<typeof closeHospitalContract>): Promise<ResOf<typeof closeHospitalContract>> {
    const hospital = await svc.confirmClose(auth, params.hospitalId, body);
    // Audit before closing: closing may close this administrator's own account too.
    await audit(req, { action: 'hospital.close', resourceType: 'hospital', resourceId: hospital.id, metadata: { reason: body.reason ?? null } });
    return { ok: true, ...(await svc.close(auth.userId, hospital.id, body.reason ?? null)) };
  },
};
