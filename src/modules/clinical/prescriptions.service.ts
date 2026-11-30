import type { z } from 'zod';
import { forbidden, notFound } from '../../core/errors/app-error.js';
import { loadAccessibleEncounter } from '../../core/access/policies.js';
import type { AuthContext } from '../../middleware/auth.middleware.js';
import { notify } from '../notifications/notification.service.js';
import { systemMessage } from '../encounters/message.service.js';
import { clinicalRepository as repo } from './clinical.repository.js';
import { loadClinicianEncounter } from './clinical.service.js';
import { renderPrescriptionPdf } from './prescription-pdf.service.js';
import type { prescriptionItemInput } from './clinical.dto.js';

/** E-prescriptions: issued by the verified assigned doctor during an open consultation; revocable; PDF on demand. */
export const prescriptionsService = {
  async issue(auth: AuthContext, encounterId: string, input: { items: z.output<typeof prescriptionItemInput>[]; notes?: string }) {
    const e = await loadClinicianEncounter(auth, encounterId);
    if (e.doctorId !== auth.userId || e.status !== 'WITH_DOCTOR') throw forbidden('You can prescribe only in your active consultation');
    if ((await repo.doctorProfile(auth.userId))?.verificationStatus !== 'VERIFIED') throw forbidden('Your licence has not been verified');
    const rx = await repo.createPrescription({ encounterId: e.id, doctorId: auth.userId, patientId: e.patientId, notes: input.notes, items: input.items });
    await systemMessage(e.id, `A prescription with ${rx.items.length} item(s) has been issued. Find it under Prescriptions.`);
    await notify([e.patientId], { type: 'prescription.issued', title: 'New prescription', body: 'Your doctor issued a prescription.', data: { encounterId: e.id, prescriptionId: rx.id } });
    return rx;
  },

  async forEncounter(auth: AuthContext, encounterId: string) {
    const e = await loadAccessibleEncounter(auth, encounterId);
    return repo.prescriptionsForEncounter(e.id);
  },

  /** Patients see prescriptions issued to them; doctors those they issued. */
  mine: (auth: AuthContext) => repo.prescriptionsFor(auth.role === 'PATIENT' ? { patientId: auth.userId } : { doctorId: auth.userId }),

  async pdf(auth: AuthContext, id: string) {
    const rx = await repo.prescriptionForPdf(id);
    if (!rx || !(await loadAccessibleEncounter(auth, rx.encounterId).catch(() => null))) throw notFound('Prescription');
    return { rx, pdf: await renderPrescriptionPdf(rx, rx.encounter.hospital?.name ?? null) };
  },

  async revoke(doctorId: string, id: string) {
    if (!(await repo.revokePrescription(id, doctorId)).count) throw notFound('Prescription');
  },
};
