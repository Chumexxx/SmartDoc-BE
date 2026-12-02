import type { Prisma } from '@prisma/client';
import { prisma } from '../database/prisma.js';

/** Data access for the WhatsApp channel: patients by phone, their WhatsApp consultation, and undelivered replies. */
export const whatsappRepository = {
  userByPhone: (phone: string) => prisma.user.findUnique({ where: { phone }, include: { patientProfile: { select: { dataProcessingConsentAt: true } } } }),

  /** A patient who wrote to SmartDoc on WhatsApp: no email or password; WhatsApp has already verified the number. */
  createPatient: (data: { phone: string; firstName: string; lastName: string }) =>
    prisma.user.create({
      data: { ...data, role: 'PATIENT', status: 'ACTIVE', phoneVerifiedAt: new Date(), whatsappOptInAt: new Date(), whatsappLastInboundAt: new Date(), patientProfile: { create: {} } },
      include: { patientProfile: { select: { dataProcessingConsentAt: true } } },
    }),

  updateUser: (id: string, data: Prisma.UserUpdateInput) => prisma.user.update({ where: { id }, data }),
  giveConsent: (userId: string) => prisma.patientProfile.update({ where: { userId }, data: { dataProcessingConsentAt: new Date() } }),

  activeEncounter: (patientId: string) =>
    prisma.encounter.findFirst({ where: { patientId, channel: 'WHATSAPP', status: { not: 'CLOSED' } }, orderBy: { createdAt: 'desc' } }),

  /** What a reply needs to reach the patient on WhatsApp. */
  encounterForRelay: (encounterId: string) =>
    prisma.encounter.findUnique({
      where: { id: encounterId },
      select: {
        id: true,
        channel: true,
        status: true,
        patient: { select: { id: true, phone: true, firstName: true, whatsappOptOutAt: true, whatsappLastInboundAt: true } },
        doctor: { select: { firstName: true, lastName: true } },
      },
    }),

  markPending: (messageId: string) => prisma.message.update({ where: { id: messageId }, data: { whatsappPendingAt: new Date() } }),
  pendingFor: (patientId: string) =>
    prisma.message.findMany({
      where: { whatsappPendingAt: { not: null }, encounter: { patientId, channel: 'WHATSAPP' } },
      include: { attachment: true, sender: { select: { role: true, firstName: true, lastName: true } } },
      orderBy: { createdAt: 'asc' },
      take: 20,
    }),
  clearPending: (ids: string[]) => prisma.message.updateMany({ where: { id: { in: ids } }, data: { whatsappPendingAt: null } }),

  /** Single-use sign-in links, stored hashed like one-time codes. */
  createMagicLink: (userId: string, codeHash: string, expiresAt: Date) => prisma.otpCode.create({ data: { userId, purpose: 'MAGIC_LINK', codeHash, expiresAt } }),
  useMagicLink: async (codeHash: string) => {
    const link = await prisma.otpCode.findFirst({ where: { codeHash, purpose: 'MAGIC_LINK', usedAt: null, expiresAt: { gt: new Date() } } });
    if (!link) return null;
    // Only one request can claim it.
    const claimed = await prisma.otpCode.updateMany({ where: { id: link.id, usedAt: null }, data: { usedAt: new Date() } });
    return claimed.count ? link.userId : null;
  },
};
