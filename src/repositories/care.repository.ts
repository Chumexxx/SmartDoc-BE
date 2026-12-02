import type { FollowUpStatus, Prisma } from '@prisma/client';
import { prisma } from '../database/prisma.js';

const recipient = { select: { id: true, phone: true, firstName: true, whatsappOptOutAt: true, whatsappLastInboundAt: true } } as const;

/** Medicine reminders and follow-up check-ins. */
export const careRepository = {
  // ─── Reminders ───────────────────────────────────────────────────────────
  createReminders: (rows: Prisma.DoseReminderCreateManyInput[]) => prisma.doseReminder.createMany({ data: rows }),
  cancelFutureReminders: (prescriptionId: string) =>
    prisma.doseReminder.deleteMany({ where: { item: { prescriptionId }, sentAt: null, takenAt: null, dueAt: { gt: new Date() } } }),

  /** Due now (within the grace period), not sent, and on a prescription that is still active with reminders on. */
  dueReminders: (now: Date, since: Date) =>
    prisma.doseReminder.findMany({
      where: { sentAt: null, takenAt: null, skippedAt: null, dueAt: { lte: now, gt: since }, item: { prescription: { revokedAt: null, remindersEnabled: true } } },
      include: { item: { select: { drugName: true, strength: true, dose: true, instructions: true } } },
      orderBy: { dueAt: 'asc' },
      take: 500,
    }),
  markSent: (ids: string[]) => prisma.doseReminder.updateMany({ where: { id: { in: ids } }, data: { sentAt: new Date() } }),
  recipients: (ids: string[]) => prisma.user.findMany({ where: { id: { in: ids } }, select: recipient.select }),

  markTaken: (patientId: string, id: string) => prisma.doseReminder.updateMany({ where: { id, patientId, takenAt: null }, data: { takenAt: new Date() } }),
  /** The most recent reminder sent in the last 12 hours that isn't marked taken (for "TAKEN" on WhatsApp). */
  latestOpenReminder: (patientId: string) =>
    prisma.doseReminder.findFirst({ where: { patientId, takenAt: null, sentAt: { not: null }, dueAt: { gt: new Date(Date.now() - 12 * 3600_000) } }, orderBy: { dueAt: 'desc' } }),

  activePrescriptions: (patientId: string) =>
    prisma.prescription.findMany({
      where: { patientId, revokedAt: null, items: { some: { reminders: { some: {} } } } },
      include: {
        doctor: { select: { firstName: true, lastName: true } },
        items: { include: { reminders: { orderBy: { dueAt: 'asc' }, select: { id: true, dueAt: true, sentAt: true, takenAt: true } } } },
      },
      orderBy: { issuedAt: 'desc' },
    }),
  setRemindersEnabled: (patientId: string, prescriptionId: string, enabled: boolean) =>
    prisma.prescription.updateMany({ where: { id: prescriptionId, patientId }, data: { remindersEnabled: enabled } }),

  // ─── Follow-ups ──────────────────────────────────────────────────────────
  createFollowUp: (data: Prisma.FollowUpUncheckedCreateInput) => prisma.followUp.create({ data }),
  followUpsForEncounter: (encounterId: string) => prisma.followUp.findMany({ where: { encounterId }, orderBy: { dueAt: 'asc' } }),
  followUp: (id: string) => prisma.followUp.findUnique({ where: { id } }),
  updateFollowUp: (id: string, data: Prisma.FollowUpUncheckedUpdateInput) => prisma.followUp.update({ where: { id }, data }),
  dueFollowUps: (now: Date) => prisma.followUp.findMany({ where: { status: 'SCHEDULED', dueAt: { lte: now } }, take: 200, orderBy: { dueAt: 'asc' } }),
  waitingFollowUps: (patientId: string) => prisma.followUp.findMany({ where: { patientId, status: 'SENT' }, orderBy: { sentAt: 'desc' } }),
  latestWaitingFollowUp: (patientId: string) => prisma.followUp.findFirst({ where: { patientId, status: 'SENT' }, orderBy: { sentAt: 'desc' } }),
  /** Claim a check-in for answering (only one answer counts). */
  answer: (id: string, status: FollowUpStatus, responseNoteEnc: string | null) =>
    prisma.followUp.updateMany({ where: { id, status: 'SENT' }, data: { status, respondedAt: new Date(), responseNoteEnc } }),
  names: (ids: string[]) => prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true, role: true } }),
};
