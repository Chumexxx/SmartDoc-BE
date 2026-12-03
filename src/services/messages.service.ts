import type { MessageType, SenderType } from '@prisma/client';
import { encountersRepository as repo } from '../repositories/encounters.repository.js';
import { encryptNullable } from '../security/crypto.js';
import { emitToEncounter } from '../realtime/socket.js';
import { toMessageDto, type MessageDto } from '../dtos/encounters.dto.js';
import { relayToWhatsApp } from './whatsapp-outbound.service.js';
import { logger } from '../utils/logger.js';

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
    const existing = await repo.findByIdempotencyKey(m.encounterId, m.idempotencyKey);
    if (existing) return toMessageDto(existing);
  }
  const msg = await repo.createMessage({
    encounterId: m.encounterId,
    senderType: m.senderType,
    senderId: m.senderId ?? null,
    type: m.type ?? 'TEXT',
    bodyEnc: encryptNullable(m.text),
    transcriptEnc: encryptNullable(m.transcript),
    attachmentId: m.attachmentId ?? null,
    idempotencyKey: m.idempotencyKey ?? null,
  });
  const dto = toMessageDto(msg);
  emitToEncounter(m.encounterId, 'message:new', dto);
  // WhatsApp consultations: the patient gets replies there too. Never blocks or breaks the in-app message.
  await relayToWhatsApp(dto).catch((err: unknown) => logger.error({ err, messageId: dto.id }, 'WhatsApp relay failed'));
  return dto;
}

export const systemMessage = (encounterId: string, text: string) => postMessage({ encounterId, senderType: 'SYSTEM', text });
