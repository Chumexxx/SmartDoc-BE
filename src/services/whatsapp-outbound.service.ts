import type { Attachment, Message } from '@prisma/client';
import { env } from '../config/env.js';
import { whatsapp, type WhatsAppOutgoing } from '../integrations/whatsapp.js';
import { signFileUrl } from '../integrations/storage.js';
import { reportError } from '../integrations/sentry.js';
import { randomToken, sha256 } from '../security/crypto.js';
import { decryptNullable } from '../security/crypto.js';
import { logger } from '../utils/logger.js';
import { WA_TEMPLATES, WA_TEMPLATE_LANGUAGE, WA_WINDOW_MS } from '../models/whatsapp.model.js';
import { whatsappRepository as repo } from '../repositories/whatsapp.repository.js';
import type { MessageDto } from '../dtos/encounters.dto.js';

/** Who a WhatsApp message goes to. */
export interface WhatsAppRecipient {
  id: string;
  phone: string | null;
  firstName: string;
  whatsappOptOutAt: Date | null;
  whatsappLastInboundAt: Date | null;
}

export const windowOpen = (p: Pick<WhatsAppRecipient, 'whatsappLastInboundAt'>, now = Date.now()) =>
  !!p.whatsappLastInboundAt && now - p.whatsappLastInboundAt.getTime() < WA_WINDOW_MS;

/** Can this patient be reached on WhatsApp at all (they wrote to us, and haven't said STOP)? */
export const reachable = (p: WhatsAppRecipient) => !!p.phone && !!p.whatsappLastInboundAt && !p.whatsappOptOutAt;

const MAGIC_TTL_MS = 15 * 60_000;

/**
 * A single-use sign-in link (15 minutes) to a page in the web app, for patients who only use WhatsApp: to pay, join a
 * call, or see their prescriptions and records. `next` must be an in-app path.
 */
export async function createMagicLink(userId: string, next: string) {
  const token = randomToken(32);
  await repo.createMagicLink(userId, sha256(token), new Date(Date.now() + MAGIC_TTL_MS));
  const path = next.startsWith('/app') ? next : '/app';
  return `${env.WEB_APP_URL}/m/${token}?next=${encodeURIComponent(path)}`;
}

/**
 * Send to a patient on WhatsApp. Inside the 24-hour window the message goes as is; outside it only an approved
 * template can be sent (when one is given). Never throws: WhatsApp being down must not break the app.
 * Returns whether the free-form message itself was delivered.
 */
export async function sendToPatient(p: WhatsAppRecipient, msg: WhatsAppOutgoing, template?: { name: string; params: string[]; codeButton?: string }) {
  if (!p.phone || p.whatsappOptOutAt) return false;
  try {
    if (msg.kind === 'template' || windowOpen(p)) {
      await whatsapp().send(p.phone, msg);
      return true;
    }
    if (template) await whatsapp().send(p.phone, { kind: 'template', language: WA_TEMPLATE_LANGUAGE, ...template });
  } catch (err) {
    logger.error({ err, userId: p.id }, 'WhatsApp send failed');
    reportError(err, { extra: { feature: 'whatsapp' } });
  }
  return false;
}

const MEDIA_FOR: Record<string, 'audio' | 'image' | 'video' | 'document'> = { VOICE_NOTE: 'audio', IMAGE: 'image', VIDEO: 'video', FILE: 'document' };

/** The WhatsApp messages for one consultation message: its text (with who wrote it), then any media. */
async function render(
  m: Pick<MessageDto, 'senderType' | 'type' | 'text'> & { attachmentId: string | null },
  ctx: { patientId: string; encounterId: string; status: string; doctorName: string | null },
): Promise<WhatsAppOutgoing[]> {
  const out: WhatsAppOutgoing[] = [];
  let text = m.text ?? '';
  if (text && m.senderType === 'DOCTOR' && ctx.doctorName) text = `*${ctx.doctorName}:*\n${text}`;
  // Things WhatsApp can't do itself (pay, see prescriptions) open the web app, already signed in.
  if (m.senderType === 'SYSTEM' && ctx.status === 'AWAITING_PAYMENT' && /pay/i.test(text)) {
    text += `\n\nPay securely here: ${await createMagicLink(ctx.patientId, `/app/consultations/${ctx.encounterId}`)}`;
  } else if (m.senderType === 'SYSTEM' && /prescription/i.test(text) && !m.attachmentId) {
    text += `\n\nSee and download it here: ${await createMagicLink(ctx.patientId, '/app/prescriptions')}`;
  }
  const media = m.attachmentId ? MEDIA_FOR[m.type] : undefined;
  if (media) {
    // WhatsApp's servers fetch the file from a short-lived signed link, issued to the patient.
    const { url } = signFileUrl(m.attachmentId!, ctx.patientId);
    out.push({ kind: 'media', media, link: url, caption: media === 'audio' ? undefined : text || undefined });
    if (media === 'audio' && text) out.unshift({ kind: 'text', body: text });
  } else if (text) {
    out.push({ kind: 'text', body: text });
  }
  return out;
}

/**
 * Called for every new message in a consultation. In WhatsApp consultations, replies from the assistant, the doctor
 * and SmartDoc go to the patient's WhatsApp. If the 24-hour window has closed, the message is held and the patient
 * gets a template saying a message is waiting; it's delivered as soon as they write back.
 */
export async function relayToWhatsApp(dto: MessageDto) {
  if (dto.senderType === 'PATIENT') return;
  const e = await repo.encounterForRelay(dto.encounterId);
  if (!e || e.channel !== 'WHATSAPP' || !reachable(e.patient)) return;
  const doctorName = e.doctor ? `Dr ${e.doctor.firstName} ${e.doctor.lastName}` : null;
  if (!windowOpen(e.patient)) {
    await repo.markPending(dto.id);
    const from = dto.senderType === 'DOCTOR' && doctorName ? doctorName : 'SmartDoc';
    await sendToPatient(e.patient, { kind: 'text', body: '' }, { name: WA_TEMPLATES.newMessage, params: [e.patient.firstName, from] });
    return;
  }
  const parts = await render({ ...dto, attachmentId: dto.attachment?.id ?? null }, { patientId: e.patient.id, encounterId: e.id, status: e.status, doctorName });
  for (const part of parts) await sendToPatient(e.patient, part);
}

/** Deliver replies held while the window was closed (called when the patient writes again). */
export async function deliverPending(patient: WhatsAppRecipient) {
  const pending = await repo.pendingFor(patient.id);
  if (!pending.length) return;
  for (const m of pending as (Message & { attachment: Attachment | null; sender: { role: string; firstName: string; lastName: string } | null })[]) {
    const parts = await render(
      { senderType: m.senderType, type: m.type, text: decryptNullable(m.bodyEnc), attachmentId: m.attachmentId },
      { patientId: patient.id, encounterId: m.encounterId, status: '', doctorName: m.sender?.role === 'DOCTOR' ? `Dr ${m.sender.firstName} ${m.sender.lastName}` : null },
    );
    for (const part of parts) await sendToPatient(patient, part);
  }
  await repo.clearPending(pending.map((m) => m.id));
}
