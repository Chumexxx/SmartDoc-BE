import type { MessageType, SenderType } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { encryptNullable } from '../../core/security/crypto.js';
import { emitToEncounter } from '../../realtime/socket.js';
import { toMessageDto, type MessageDto } from './encounter.dto.js';

interface NewMessage {
  encounterId: string;
  senderType: SenderType;
  senderId?: string | null;
  type?: MessageType;
  text?: string | null;
  transcript?: string | null;
  attachmentId?: string | null;
  idempotencyKey?: string | null;
}

/** Store (encrypted), bump the encounter, and broadcast to everyone in the consultation room. */
export async function postMessage(m: NewMessage): Promise<MessageDto> {
  if (m.idempotencyKey) {
    const existing = await prisma.message.findUnique({
      where: { encounterId_idempotencyKey: { encounterId: m.encounterId, idempotencyKey: m.idempotencyKey } },
      include: { attachment: true },
    });
    if (existing) return toMessageDto(existing);
  }
  const msg = await prisma.message.create({
    data: {
      encounterId: m.encounterId,
      senderType: m.senderType,
      senderId: m.senderId ?? null,
      type: m.type ?? 'TEXT',
      bodyEnc: encryptNullable(m.text),
      transcriptEnc: encryptNullable(m.transcript),
      attachmentId: m.attachmentId ?? null,
      idempotencyKey: m.idempotencyKey ?? null,
    },
    include: { attachment: true },
  });
  await prisma.encounter.update({ where: { id: m.encounterId }, data: { lastMessageAt: msg.createdAt } });
  const dto = toMessageDto(msg);
  emitToEncounter(m.encounterId, 'message:new', dto);
  return dto;
}

export const systemMessage = (encounterId: string, text: string) => postMessage({ encounterId, senderType: 'SYSTEM', text });
