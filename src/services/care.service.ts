import type { FollowUp } from '@prisma/client';
import { badRequest, forbidden, notFound } from '../errors/app-error.js';
import type { AuthContext } from '../middleware/auth.middleware.js';
import { loadAccessibleEncounter } from '../security/policies.js';
import { encryptNullable } from '../security/crypto.js';
import { doseTimes, REMINDER_GRACE_MS } from '../rules/reminders.rules.js';
import { WA_BUTTONS, WA_TEMPLATES } from '../models/whatsapp.model.js';
import type { RequestMeta } from '../models/request.model.js';
import { careRepository as repo } from '../repositories/care.repository.js';
import { notify } from './notifications.service.js';
import { reachable, sendToPatient } from './whatsapp-outbound.service.js';
import { encountersService } from './encounters.service.js';
import { audit } from './audit.service.js';

const DAY_MS = 24 * 3600_000;

/** Act as the patient (for consultations opened from a follow-up answer or a WhatsApp message). */
export const patientAuth = (userId: string): AuthContext => ({ userId, role: 'PATIENT', mfa: false, sessionId: 'care' });

const medicineLine = (i: { drugName: string; strength: string | null; dose: string }) => `${i.drugName}${i.strength ? ` ${i.strength}` : ''}, ${i.dose}`;

export type Feeling = 'BETTER' | 'SAME' | 'WORSE';

/**
 * Follow-up care: medicine reminders from prescriptions, and check-ins the doctor schedules. Reminders and check-ins
 * reach the patient in the app (in-app + push) and, for WhatsApp patients, on WhatsApp.
 */
export const careService = {
  // ─── Medicine reminders ─────────────────────────────────────────────────
  /** Schedule a reminder for every dose of every item that has a structured schedule (times a day × days). */
  async scheduleReminders(rx: { id: string; patientId: string; issuedAt: Date; items: { id: string; timesPerDay: number | null; durationDays: number | null }[] }) {
    const rows = rx.items.flatMap((item) =>
      item.timesPerDay && item.durationDays ? doseTimes(rx.issuedAt, item.timesPerDay, item.durationDays).map((dueAt) => ({ itemId: item.id, patientId: rx.patientId, dueAt })) : [],
    );
    if (rows.length) await repo.createReminders(rows);
    return rows.length;
  },

  cancelReminders: (prescriptionId: string) => repo.cancelFutureReminders(prescriptionId),

  /** Job (every 5 minutes): send reminders that are due. Late ones (over 2 hours) are skipped, not sent. */
  async sendDueReminders(now = new Date()) {
    const due = await repo.dueReminders(now, new Date(now.getTime() - REMINDER_GRACE_MS));
    if (!due.length) return 0;
    const people = new Map((await repo.recipients([...new Set(due.map((r) => r.patientId))])).map((p) => [p.id, p]));
    for (const r of due) {
      const what = medicineLine(r.item);
      await notify([r.patientId], { type: 'medicine.reminder', title: 'Time for your medicine', body: what, data: { reminderId: r.id } });
      const p = people.get(r.patientId);
      if (p && reachable(p)) {
        await sendToPatient(
          p,
          { kind: 'buttons', body: `💊 Time for your medicine: ${what}.${r.item.instructions ? `\n${r.item.instructions}` : ''}\n\nTap when you've taken it.`, buttons: [{ id: `${WA_BUTTONS.taken}:${r.id}`, title: 'Taken' }] },
          { name: WA_TEMPLATES.doseReminder, params: [p.firstName, what] },
        );
      }
    }
    await repo.markSent(due.map((r) => r.id));
    return due.length;
  },

  async markTaken(patientId: string, reminderId: string) {
    if (!(await repo.markTaken(patientId, reminderId)).count) throw notFound('Reminder');
    return { ok: true as const };
  },

  /** "TAKEN" on WhatsApp: the most recent reminder. */
  async markLatestTaken(patientId: string) {
    const r = await repo.latestOpenReminder(patientId);
    if (!r) return false;
    await repo.markTaken(patientId, r.id);
    return true;
  },

  async setRemindersEnabled(patientId: string, prescriptionId: string, enabled: boolean) {
    if (!(await repo.setRemindersEnabled(patientId, prescriptionId, enabled)).count) throw notFound('Prescription');
    return { ok: true as const, enabled };
  },

  /** The patient's medicines with reminders: what's due today, what's next, and how many doses were taken. */
  async myMedicines(patientId: string, now = new Date()) {
    const list = await repo.activePrescriptions(patientId);
    return list.map((rx) => {
      const reminders = rx.items.flatMap((i) => i.reminders.map((r) => ({ ...r, itemId: i.id })));
      const past = reminders.filter((r) => r.dueAt <= now);
      return {
        prescriptionId: rx.id,
        doctor: `Dr ${rx.doctor.firstName} ${rx.doctor.lastName}`,
        issuedAt: rx.issuedAt.toISOString(),
        remindersEnabled: rx.remindersEnabled,
        adherence: { due: past.length, taken: past.filter((r) => r.takenAt).length },
        items: rx.items
          .filter((i) => i.reminders.length)
          .map((i) => ({
            id: i.id,
            name: medicineLine(i),
            instructions: i.instructions,
            timesPerDay: i.timesPerDay,
            // Today's doses and anything in the next 24 hours, so the screen can show "next dose" and tick off doses.
            doses: i.reminders
              .filter((r) => r.dueAt.getTime() > now.getTime() - DAY_MS && r.dueAt.getTime() < now.getTime() + DAY_MS)
              .map((r) => ({ id: r.id, dueAt: r.dueAt.toISOString(), takenAt: r.takenAt?.toISOString() ?? null })),
            remaining: i.reminders.filter((r) => r.dueAt > now).length,
          })),
      };
    });
  },

  // ─── Follow-up check-ins ────────────────────────────────────────────────
  /** The treating doctor schedules a check-in, during or after the consultation. */
  async scheduleFollowUp(auth: AuthContext, meta: RequestMeta, encounterId: string, input: { afterDays: number; note?: string }) {
    const e = await loadAccessibleEncounter(auth, encounterId);
    if (e.doctorId !== auth.userId) throw forbidden('Only the doctor who treated this patient can schedule a check-in');
    if (e.status !== 'WITH_DOCTOR' && e.status !== 'CLOSED') throw badRequest('Check-ins can be scheduled once you are treating the patient');
    const f = await repo.createFollowUp({ encounterId: e.id, patientId: e.patientId, doctorId: auth.userId, dueAt: new Date(Date.now() + input.afterDays * DAY_MS), note: input.note });
    await audit(meta, { action: 'follow_up.schedule', resourceType: 'follow_up', resourceId: f.id, patientId: e.patientId, metadata: { afterDays: input.afterDays } });
    return toFollowUpDto(f);
  },

  async followUpsForEncounter(auth: AuthContext, encounterId: string) {
    const e = await loadAccessibleEncounter(auth, encounterId);
    return (await repo.followUpsForEncounter(e.id)).map(toFollowUpDto);
  },

  async cancelFollowUp(auth: AuthContext, meta: RequestMeta, id: string) {
    const f = await repo.followUp(id);
    if (!f || f.doctorId !== auth.userId) throw notFound('Check-in');
    if (f.status !== 'SCHEDULED') throw badRequest('This check-in has already been sent');
    await repo.updateFollowUp(id, { status: 'CANCELLED' });
    await audit(meta, { action: 'follow_up.cancel', resourceType: 'follow_up', resourceId: id, patientId: f.patientId });
    return { ok: true as const };
  },

  /** Job (hourly): ask patients how they feel, in the app and on WhatsApp. */
  async sendDueFollowUps(now = new Date()) {
    const due = await repo.dueFollowUps(now);
    if (!due.length) return 0;
    const people = new Map((await repo.recipients([...new Set(due.map((f) => f.patientId))])).map((p) => [p.id, p]));
    const doctors = new Map((await repo.names([...new Set(due.map((f) => f.doctorId))])).map((d) => [d.id, `Dr ${d.firstName} ${d.lastName}`]));
    for (const f of due) {
      const doctor = doctors.get(f.doctorId) ?? 'your doctor';
      await notify([f.patientId], { type: 'follow_up.check_in', title: 'How are you feeling?', body: `${doctor} asked us to check on you. Tap to answer.`, data: { followUpId: f.id, encounterId: f.encounterId } });
      const p = people.get(f.patientId);
      if (p && reachable(p)) {
        await sendToPatient(
          p,
          {
            kind: 'buttons',
            body: `Hello ${p.firstName}, ${doctor} asked us to check on you.${f.note ? `\n\n${f.note}` : ''}\n\nHow are you feeling since your consultation?`,
            buttons: [
              { id: `${WA_BUTTONS.better}:${f.id}`, title: 'Better' },
              { id: `${WA_BUTTONS.same}:${f.id}`, title: 'The same' },
              { id: `${WA_BUTTONS.worse}:${f.id}`, title: 'Worse' },
            ],
          },
          { name: WA_TEMPLATES.followUp, params: [p.firstName, doctor] },
        );
      }
      await repo.updateFollowUp(f.id, { status: 'SENT', sentAt: new Date() });
    }
    return due.length;
  },

  waitingFollowUps: async (patientId: string) => (await repo.waitingFollowUps(patientId)).map(toFollowUpDto),

  /**
   * The patient answers. Better or the same: their doctor is told. Worse: a new consultation opens with the assistant,
   * which triages it as usual (emergencies included), and the doctor is told.
   */
  async respondToFollowUp(meta: RequestMeta, patientId: string, id: string, feeling: Feeling, note: string | undefined, channel: 'WEB' | 'MOBILE' | 'WHATSAPP') {
    const f = await repo.followUp(id);
    if (!f || f.patientId !== patientId) throw notFound('Check-in');
    if (!(await repo.answer(f.id, feeling, encryptNullable(note?.trim() || null))).count) throw badRequest('You have already answered this check-in');
    let encounterId: string | null = null;
    if (feeling === 'WORSE') {
      const started = await encountersService.start(meta, patientId, { channel });
      encounterId = started.id;
      await repo.updateFollowUp(f.id, { followUpEncounterId: encounterId });
      await encountersService.sendText(patientAuth(patientId), meta, encounterId, {
        text: note?.trim() ? `Follow-up: I feel worse since my last consultation. ${note.trim()}` : 'Follow-up: I feel worse since my last consultation.',
      });
    }
    const [patient] = await repo.names([patientId]);
    const label = feeling === 'BETTER' ? 'feels better' : feeling === 'SAME' ? 'feels the same' : 'feels worse';
    await notify(
      [f.doctorId],
      { type: 'follow_up.answer', title: `${patient?.firstName ?? 'Your patient'} ${label}`, body: note?.trim() ? note.trim().slice(0, 140) : 'Answer to your check-in.', data: { encounterId: encounterId ?? f.encounterId, followUpId: f.id } },
      { urgent: feeling === 'WORSE' },
    );
    await audit(meta, { action: 'follow_up.answer', resourceType: 'follow_up', resourceId: f.id, patientId, metadata: { feeling } });
    return { status: feeling, encounterId };
  },

  /** A WhatsApp answer without a specific check-in: the most recent one waiting. */
  async respondToLatest(meta: RequestMeta, patientId: string, feeling: Feeling) {
    const f = await repo.latestWaitingFollowUp(patientId);
    if (!f) return null;
    return this.respondToFollowUp(meta, patientId, f.id, feeling, undefined, 'WHATSAPP');
  },
};

export const toFollowUpDto = (f: FollowUp) => ({
  id: f.id,
  encounterId: f.encounterId,
  dueAt: f.dueAt.toISOString(),
  note: f.note,
  status: f.status,
  sentAt: f.sentAt?.toISOString() ?? null,
  respondedAt: f.respondedAt?.toISOString() ?? null,
  followUpEncounterId: f.followUpEncounterId,
});
