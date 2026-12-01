import type { CtxOf, ResOf } from '../routes/define-route.js';
import { audit } from '../services/audit.service.js';
import { clinicalService } from '../services/clinical.service.js';
import { prescriptionsService } from '../services/prescriptions.service.js';
import { callsService } from '../services/calls.service.js';
import { patientRecordsService } from '../services/patient-records.service.js';
import {
  toPrescriptionDto,
  type acceptContract,
  type approveSummary,
  type encounterPrescriptions,
  type endCall,
  type getSummary,
  type issuePrescription,
  type joinCall,
  type myPatients,
  type myPrescriptions,
  type overrideTriage,
  type patientRecord,
  type prescriptionPdf,
  type queueContract,
  type revokePrescription,
  type startCall,
} from '../dtos/clinical.dto.js';

/** HTTP layer for doctors (and hospitals, for records): every touch of a patient's data is audited against them. */
export const clinicalController = {
  queue: ({ auth }: CtxOf<typeof queueContract>): Promise<ResOf<typeof queueContract>> => clinicalService.queue(auth.userId),

  async accept({ auth, params, req }: CtxOf<typeof acceptContract>): Promise<ResOf<typeof acceptContract>> {
    const { result, encounter } = await clinicalService.accept(auth.userId, params.id);
    await audit(req, { action: 'encounter.accept', resourceType: 'encounter', resourceId: params.id, patientId: encounter.patientId });
    return result;
  },

  async summary({ auth, params, query, req }: CtxOf<typeof getSummary>): Promise<ResOf<typeof getSummary>> {
    const { encounter: e, summary } = await clinicalService.summary(auth, params.id, query.regenerate);
    await audit(req, { action: 'encounter.summary.read', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return summary;
  },

  async approveSummary({ auth, params, body, req }: CtxOf<typeof approveSummary>): Promise<ResOf<typeof approveSummary>> {
    const { encounter: e, summary } = await clinicalService.approveSummary(auth, params.id, body.content);
    await audit(req, { action: 'encounter.summary.approve', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return summary;
  },

  async overrideTriage({ auth, params, body, req }: CtxOf<typeof overrideTriage>): Promise<ResOf<typeof overrideTriage>> {
    const e = await clinicalService.overrideTriage(auth, params.id, body.level, body.rationale);
    await audit(req, { action: 'encounter.triage.override', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId, metadata: { level: body.level } });
    return { ok: true };
  },

  async issuePrescription({ auth, params, body, req }: CtxOf<typeof issuePrescription>): Promise<ResOf<typeof issuePrescription>> {
    const rx = await prescriptionsService.issue(auth, params.id, body);
    await audit(req, { action: 'prescription.issue', resourceType: 'prescription', resourceId: rx.id, patientId: rx.patientId });
    return toPrescriptionDto(rx);
  },

  encounterPrescriptions: async ({ auth, params }: CtxOf<typeof encounterPrescriptions>): Promise<ResOf<typeof encounterPrescriptions>> =>
    (await prescriptionsService.forEncounter(auth, params.id)).map(toPrescriptionDto),

  myPrescriptions: async ({ auth }: CtxOf<typeof myPrescriptions>): Promise<ResOf<typeof myPrescriptions>> => (await prescriptionsService.mine(auth)).map(toPrescriptionDto),

  async prescriptionPdf({ auth, params, req, res }: CtxOf<typeof prescriptionPdf>) {
    const { rx, pdf } = await prescriptionsService.pdf(auth, params.id);
    await audit(req, { action: 'prescription.download', resourceType: 'prescription', resourceId: rx.id, patientId: rx.patientId });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="prescription-${rx.id.slice(0, 8)}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(pdf);
  },

  async revokePrescription({ auth, params, req }: CtxOf<typeof revokePrescription>): Promise<ResOf<typeof revokePrescription>> {
    await prescriptionsService.revoke(auth.userId, params.id);
    await audit(req, { action: 'prescription.revoke', resourceType: 'prescription', resourceId: params.id });
    return { ok: true };
  },

  async startCall({ auth, params, body, req }: CtxOf<typeof startCall>): Promise<ResOf<typeof startCall>> {
    const { call, patientId, token } = await callsService.start(auth, params.id, body.type);
    await audit(req, { action: 'call.start', resourceType: 'call', resourceId: call.id, patientId, metadata: { type: body.type } });
    return token;
  },

  async joinCall({ auth, params, req }: CtxOf<typeof joinCall>): Promise<ResOf<typeof joinCall>> {
    const { call, token } = await callsService.join(auth, params.id);
    await audit(req, { action: 'call.join', resourceType: 'call', resourceId: call.id, patientId: call.encounter.patientId });
    return token;
  },

  async endCall({ auth, params }: CtxOf<typeof endCall>): Promise<ResOf<typeof endCall>> {
    await callsService.end(auth, params.id);
    return { ok: true };
  },

  async myPatients({ auth, query, req }: CtxOf<typeof myPatients>): Promise<ResOf<typeof myPatients>> {
    const list = await patientRecordsService.myPatients(auth, query.q);
    await audit(req, { action: 'patients.list', resourceType: 'patient', metadata: { count: list.length, q: query.q ?? null } });
    return list;
  },

  async patientRecord({ auth, params, req }: CtxOf<typeof patientRecord>): Promise<ResOf<typeof patientRecord>> {
    const { access, view } = await patientRecordsService.record(auth, params.id);
    await audit(req, { action: 'patient.record.read', resourceType: 'patient', resourceId: params.id, patientId: params.id, metadata: { basis: access.basis, accessUntil: access.until?.toISOString() ?? null } });
    return view;
  },
};
