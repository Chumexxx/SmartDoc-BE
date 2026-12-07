import type { Prisma } from '@prisma/client';
import { prisma } from '../database/prisma.js';
import { encounterPeopleInclude } from '../dtos/encounters.dto.js';

/** Data access for consultations and their messages. */
export const encountersRepository = {
  findUser: (id: string) => prisma.user.findUniqueOrThrow({ where: { id } }),
  countOpenFor: (patientId: string) => prisma.encounter.count({ where: { patientId, status: { not: 'CLOSED' } } }),
  /** The language the assistant replies in, for this consultation and as the patient's default for the next one. */
  setLanguage: (id: string, patientId: string, language: 'en' | 'pcm' | 'yo' | 'ha' | 'ig') =>
    prisma.$transaction([prisma.encounter.update({ where: { id }, data: { language, languageChosenAt: new Date() } }), prisma.user.update({ where: { id: patientId }, data: { preferredLanguage: language } })]),
  create: (data: { patientId: string; channel: 'WEB' | 'MOBILE' | 'WHATSAPP'; language: 'en' | 'pcm' | 'yo' | 'ha' | 'ig' }) => prisma.encounter.create({ data }),

  findDetail: (id: string) =>
    prisma.encounter.findUniqueOrThrow({
      where: { id },
      include: {
        ...encounterPeopleInclude,
        triages: { orderBy: { createdAt: 'desc' }, take: 1 },
        payments: { orderBy: { createdAt: 'desc' }, take: 1 },
        hospital: { select: { consultationFeeKobo: true } },
      },
    }),

  list: (where: Prisma.EncounterWhereInput, page: { skip: number; take: number }) =>
    prisma.encounter.findMany({ where, include: encounterPeopleInclude, orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }], ...page }),

  messages: (encounterId: string, after: Date | undefined, take: number) =>
    prisma.message.findMany({ where: { encounterId, ...(after ? { createdAt: { gt: after } } : {}) }, include: { attachment: true }, orderBy: { createdAt: 'asc' }, take }),

  findByIdempotencyKey: (encounterId: string, idempotencyKey: string) =>
    prisma.message.findUnique({ where: { encounterId_idempotencyKey: { encounterId, idempotencyKey } }, include: { attachment: true } }),

  createAttachment: (data: { ownerId: string; encounterId: string; storageKey: string; mimeType: string; sizeBytes: number; durationSec?: number }) => prisma.attachment.create({ data }),

  findMessage: (encounterId: string, messageId: string) => prisma.message.findFirst({ where: { id: messageId, encounterId } }),

  /** Attach the spoken version of a message, unless a concurrent request already did (then the stored one wins). */
  setSpeech: async (messageId: string, attachmentId: string) => {
    await prisma.message.updateMany({ where: { id: messageId, speechAttachmentId: null }, data: { speechAttachmentId: attachmentId } });
    return (await prisma.message.findUniqueOrThrow({ where: { id: messageId }, select: { speechAttachmentId: true } })).speechAttachmentId!;
  },

  markReadExcept: (encounterId: string, readerId: string, at: Date) =>
    prisma.message.updateMany({ where: { encounterId, readAt: null, OR: [{ senderId: null }, { senderId: { not: readerId } }] }, data: { readAt: at } }),

  /** Store a message (already encrypted) and bump the consultation's last-activity time. */
  createMessage: async (data: Prisma.MessageUncheckedCreateInput) => {
    const msg = await prisma.message.create({ data, include: { attachment: true } });
    await prisma.encounter.update({ where: { id: data.encounterId }, data: { lastMessageAt: msg.createdAt } });
    return msg;
  },

  close: (id: string, reason?: string) =>
    prisma.$transaction([
      prisma.encounter.update({ where: { id }, data: { status: 'CLOSED', closedAt: new Date(), closedReason: reason } }),
      prisma.handoff.updateMany({ where: { encounterId: id, status: { in: ['PENDING', 'ESCALATED'] } }, data: { status: 'CANCELLED' } }),
    ]),
};
