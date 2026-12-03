import type { z } from 'zod';
import { forbidden, notFound } from '../errors/app-error.js';
import { loadAccessibleEncounter } from '../security/policies.js';
import type { AuthContext } from '../middleware/auth.middleware.js';
import { notify } from './notifications.service.js';
import { systemMessage } from './messages.service.js';
import { clinicalRepository as repo } from '../repositories/clinical.repository.js';
import { loadClinicianEncounter } from './clinical.service.js';
import { renderPrescriptionPdf } from './prescription-pdf.service.js';
import { toPrescriptionDto, type prescriptionItemInput } from '../dtos/clinical.dto.js';
import type { RequestMeta } from '../models/request.model.js';
import { audit } from './audit.service.js';
import { careService } from './care.service.js';

/** E-prescriptions: issued by the verified assigned doctor during an open consultation; revocable; PDF on demand. */
export const prescriptionsService = {
  async issue(auth: AuthContext, meta: RequestMeta, encounterId: string, input: { items: z.output<typeof prescriptionItemInput>[]; notes?: string }) {
    const e = await loadClinicianEncounter(auth, encounterId);
    if (e.doctorId !== auth.userId || e.status !== 'WITH_DOCTOR') throw forbidden('You can prescribe only in your active consultation');
    if ((await repo.doctorProfile(auth.userId))?.verificationStatus !== 'VERIFIED') throw forbidden('Your licence has not been verified');
    const rx = await repo.createPrescription({ encounterId: e.id, doctorId: auth.userId, patientId: e.patientId, notes: input.notes, items: input.items });
    const reminders = await careService.scheduleReminders(rx);
    await systemMessage(e.id, `A prescription with ${rx.items.length} item(s) has been issued. Find it under Prescriptions.${reminders ? " You'll get a reminder for each dose." : ''}`);
    await notify([e.patientId], { type: 'prescription.issued', title: 'New prescription', body: 'Your doctor issued a prescription.', data: { encounterId: e.id, prescriptionId: rx.id } });
    await audit(meta, { action: 'prescription.issue', resourceType: 'prescription', resourceId: rx.id, patientId: rx.patientId });
    return toPrescriptionDto(rx);
  },

  async forEncounter(auth: AuthContext, encounterId: string) {
    const e = await loadAccessibleEncounter(auth, encounterId);
    return (await repo.prescriptionsForEncounter(e.id)).map(toPrescriptionDto);
  },

  /** Patients see prescriptions issued to them; doctors those they issued. */
  mine: async (auth: AuthContext) => (await repo.prescriptionsFor(auth.role === 'PATIENT' ? { patientId: auth.userId } : { doctorId: auth.userId })).map(toPrescriptionDto),

  /** The prescription as a PDF. Downloads are audited. */
  async pdf(auth: AuthContext, meta: RequestMeta, id: string) {
    const rx = await repo.prescriptionForPdf(id);
    if (!rx || !(await loadAccessibleEncounter(auth, rx.encounterId).catch(() => null))) throw notFound('Prescription');
    const data = await renderPrescriptionPdf(rx, rx.encounter.hospital?.name ?? null);
    await audit(meta, { action: 'prescription.download', resourceType: 'prescription', resourceId: rx.id, patientId: rx.patientId });
    return { mimeType: 'application/pdf', filename: `prescription-${rx.id.slice(0, 8)}.pdf`, data };
  },

  async revoke(meta: RequestMeta, doctorId: string, id: string) {
    if (!(await repo.revokePrescription(id, doctorId)).count) throw notFound('Prescription');
    await careService.cancelReminders(id);
    await audit(meta, { action: 'prescription.revoke', resourceType: 'prescription', resourceId: id });
    return { ok: true as const };
  },
};
