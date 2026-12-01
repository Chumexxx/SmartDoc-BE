import type { CtxOf } from '../models/handler-context.model.js';
import { sendFile } from '../utils/http-response.js';
import { clinicalService } from '../services/clinical.service.js';
import { prescriptionsService } from '../services/prescriptions.service.js';
import { callsService } from '../services/calls.service.js';
import { patientRecordsService } from '../services/patient-records.service.js';
import type {
  acceptContract,
  approveSummary,
  encounterPrescriptions,
  endCall,
  getSummary,
  issuePrescription,
  joinCall,
  myPatients,
  myPrescriptions,
  overrideTriage,
  patientRecord,
  prescriptionPdf,
  queueContract,
  revokePrescription,
  startCall,
} from '../dtos/clinical.dto.js';

/** Doctors' work (and hospitals', for records). Every touch of a patient's data is audited by the services. */
export const clinicalController = {
  queue: ({ auth }: CtxOf<typeof queueContract>) => clinicalService.queue(auth.userId),
  accept: ({ auth, meta, params }: CtxOf<typeof acceptContract>) => clinicalService.accept(meta, auth.userId, params.id),
  summary: ({ auth, meta, params, query }: CtxOf<typeof getSummary>) => clinicalService.summary(auth, meta, params.id, query.regenerate),
  approveSummary: ({ auth, meta, params, body }: CtxOf<typeof approveSummary>) => clinicalService.approveSummary(auth, meta, params.id, body.content),
  overrideTriage: ({ auth, meta, params, body }: CtxOf<typeof overrideTriage>) => clinicalService.overrideTriage(auth, meta, params.id, body.level, body.rationale),

  issuePrescription: ({ auth, meta, params, body }: CtxOf<typeof issuePrescription>) => prescriptionsService.issue(auth, meta, params.id, body),
  encounterPrescriptions: ({ auth, params }: CtxOf<typeof encounterPrescriptions>) => prescriptionsService.forEncounter(auth, params.id),
  myPrescriptions: ({ auth }: CtxOf<typeof myPrescriptions>) => prescriptionsService.mine(auth),
  prescriptionPdf: async ({ auth, meta, params, res }: CtxOf<typeof prescriptionPdf>) => sendFile(res, await prescriptionsService.pdf(auth, meta, params.id)),
  revokePrescription: ({ auth, meta, params }: CtxOf<typeof revokePrescription>) => prescriptionsService.revoke(meta, auth.userId, params.id),

  startCall: ({ auth, meta, params, body }: CtxOf<typeof startCall>) => callsService.start(auth, meta, params.id, body.type),
  joinCall: ({ auth, meta, params }: CtxOf<typeof joinCall>) => callsService.join(auth, meta, params.id),
  endCall: ({ auth, params }: CtxOf<typeof endCall>) => callsService.end(auth, params.id),

  myPatients: ({ auth, meta, query }: CtxOf<typeof myPatients>) => patientRecordsService.listPatients(auth, meta, query.q),
  patientRecord: ({ auth, meta, params }: CtxOf<typeof patientRecord>) => patientRecordsService.openRecord(auth, meta, params.id),
};
