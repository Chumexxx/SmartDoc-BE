import { env } from '../config/env.js';
import { AppError, forbidden } from '../errors/app-error.js';
import { verifyWhatsAppSignature, whatsapp } from '../integrations/whatsapp.js';
import { getTts } from '../integrations/tts.client.js';
import { reportError } from '../integrations/sentry.js';
import { logger } from '../utils/logger.js';
import { WA_BUTTONS, WA_COMMANDS, WA_TEXT, isCommand } from '../models/whatsapp.model.js';
import type { RequestMeta } from '../models/request.model.js';
import type { MediaKind } from '../models/encounters.model.js';
import { whatsappRepository as repo } from '../repositories/whatsapp.repository.js';
import { encountersService } from './encounters.service.js';
import { careService, patientAuth, type Feeling } from './care.service.js';
import { createMagicLink, deliverPending, sendToPatient, type WhatsAppRecipient } from './whatsapp-outbound.service.js';
import { audit } from './audit.service.js';

/** The parts of Meta's webhook payload SmartDoc reads. */
interface InboundMessage {
  from: string;
  id: string;
  type: string;
  text?: { body: string };
  audio?: { id: string; mime_type?: string };
  image?: { id: string; mime_type?: string; caption?: string };
  video?: { id: string; mime_type?: string; caption?: string };
  interactive?: { type: string; button_reply?: { id: string; title: string } };
  button?: { payload?: string; text?: string };
}
interface WebhookPayload {
  object?: string;
  entry?: { changes?: { value?: { contacts?: { wa_id: string; profile?: { name?: string } }[]; messages?: InboundMessage[] } }[] }[];
}

const MEDIA_KIND: Record<string, MediaKind> = { audio: 'voice', image: 'image', video: 'video' };

/** Work started by webhooks; tests wait for it with `whatsappService.idle()`. */
const inflight = new Set<Promise<unknown>>();

const metaFor = (userId: string): RequestMeta => ({ actor: { userId, role: 'PATIENT' }, ip: null, userAgent: 'WhatsApp' });

function splitName(profileName: string | undefined) {
  const parts = (profileName ?? '').trim().split(/\s+/).filter(Boolean);
  return { firstName: (parts[0] ?? 'there').slice(0, 60), lastName: parts.slice(1).join(' ').slice(0, 60) };
}

/**
 * WhatsApp: for most patients, their first (and maybe only) way into SmartDoc. No app, no sign-up form:
 *  1. A new number gets a patient account (WhatsApp has verified the number) and is asked for consent (NDPA).
 *  2. Messages and voice notes go into the same consultation, triage and doctor handoff as the apps.
 *  3. Replies from the assistant and the doctor come back on WhatsApp (whatsapp-outbound.service.ts).
 *  4. Their records are in their account: "LINK" sends a one-time sign-in link for the browser, and they can sign in
 *     to the app with their phone number.
 */
export const whatsappService = {
  /** Meta's one-time webhook check when you connect the URL. */
  verifySubscription(mode: string | undefined, token: string | undefined, challenge: string | undefined) {
    if (mode !== 'subscribe' || !env.WHATSAPP_VERIFY_TOKEN || token !== env.WHATSAPP_VERIFY_TOKEN || !challenge) throw forbidden('Webhook verification failed');
    return challenge;
  },

  /** Answer Meta at once (it retries slow webhooks), then handle the messages. Returns false for a bad signature. */
  receive(raw: Buffer, signature: string | undefined) {
    if (!verifyWhatsAppSignature(raw, signature)) return false;
    let payload: WebhookPayload;
    try {
      payload = JSON.parse(raw.toString('utf8')) as WebhookPayload;
    } catch {
      return true;
    }
    const work = this.handlePayload(payload).catch((err: unknown) => {
      logger.error({ err }, 'WhatsApp webhook handling failed');
      reportError(err, { extra: { feature: 'whatsapp' } });
    });
    inflight.add(work);
    void work.finally(() => inflight.delete(work));
    return true;
  },

  idle: () => Promise.allSettled([...inflight]),

  async handlePayload(payload: WebhookPayload) {
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        const names = new Map((value?.contacts ?? []).map((c) => [c.wa_id, c.profile?.name]));
        // One patient's messages in order; a failure with one message doesn't stop the rest.
        for (const m of value?.messages ?? []) {
          await this.handleMessage(m, names.get(m.from)).catch((err: unknown) => {
            logger.error({ err, waMessageId: m.id }, 'WhatsApp message failed');
            reportError(err, { extra: { feature: 'whatsapp' } });
          });
        }
      }
    }
  },

  async handleMessage(m: InboundMessage, profileName: string | undefined) {
    const phone = `+${m.from.replace(/\D/g, '')}`;
    const now = new Date();
    let user = await repo.userByPhone(phone);
    if (!user) {
      user = await repo.createPatient({ phone, ...splitName(profileName) });
      await audit(metaFor(user.id), { action: 'whatsapp.account.create', resourceType: 'user', resourceId: user.id, patientId: user.id });
    }
    const reply = (msg: Parameters<typeof sendToPatient>[1]) => sendToPatient({ ...user!, whatsappOptOutAt: null, whatsappLastInboundAt: now }, msg);
    if (user.role !== 'PATIENT') return reply({ kind: 'text', body: WA_TEXT.staffNumber });
    if (user.status === 'SUSPENDED' || user.status === 'DEACTIVATED') return reply({ kind: 'text', body: WA_TEXT.inactive });

    void whatsapp().markRead(m.id).catch(() => undefined);
    const text = (m.text?.body ?? m.button?.text ?? '').trim();
    const button = m.interactive?.button_reply?.id ?? m.button?.payload ?? null;

    if (isCommand(text, WA_COMMANDS.stop)) {
      await repo.updateUser(user.id, { whatsappOptOutAt: now, whatsappLastInboundAt: now });
      return reply({ kind: 'text', body: WA_TEXT.stopped });
    }
    // Writing to us (anything but STOP) opens the 24-hour window and turns WhatsApp messages back on.
    await repo.updateUser(user.id, { whatsappLastInboundAt: now, whatsappOptOutAt: null, whatsappOptInAt: user.whatsappOptInAt ?? now });
    const patient: WhatsAppRecipient = { ...user, whatsappOptOutAt: null, whatsappLastInboundAt: now };
    const meta = metaFor(user.id);
    if (isCommand(text, WA_COMMANDS.start)) return reply({ kind: 'text', body: WA_TEXT.started });

    // Consent before anything about their health is stored.
    if (!user.patientProfile?.dataProcessingConsentAt) {
      if (button === WA_BUTTONS.consentYes || isCommand(text, WA_COMMANDS.agree)) {
        await repo.giveConsent(user.id);
        await audit(meta, { action: 'consent.data_processing', resourceType: 'user', resourceId: user.id, patientId: user.id, metadata: { channel: 'WHATSAPP' } });
        return reply({ kind: 'text', body: WA_TEXT.welcome });
      }
      if (button === WA_BUTTONS.consentNo) return reply({ kind: 'text', body: WA_TEXT.declined });
      return reply({
        kind: 'buttons',
        body: WA_TEXT.consent(user.firstName).replace('{privacy}', `${env.WEB_APP_URL}/privacy`),
        buttons: [
          { id: WA_BUTTONS.consentYes, title: 'I agree' },
          { id: WA_BUTTONS.consentNo, title: 'Not now' },
        ],
      });
    }

    // Replies that waited for the window to reopen.
    await deliverPending(patient);

    if (isCommand(text, WA_COMMANDS.help)) return reply({ kind: 'text', body: WA_TEXT.help });
    if (isCommand(text, WA_COMMANDS.link)) return reply({ kind: 'text', body: WA_TEXT.link(await createMagicLink(user.id, '/app')) });

    // Medicine reminders: the "Taken" button or the word TAKEN.
    if (button?.startsWith(`${WA_BUTTONS.taken}:`)) {
      await careService.markTaken(user.id, button.split(':')[1]!).catch(() => undefined);
      return reply({ kind: 'text', body: WA_TEXT.taken });
    }
    if (isCommand(text, WA_COMMANDS.taken)) return reply({ kind: 'text', body: (await careService.markLatestTaken(user.id)) ? WA_TEXT.taken : WA_TEXT.nothingToConfirm });

    // Follow-up check-ins: the buttons, or the words better / same / worse.
    const feeling = followUpAnswer(button, text);
    if (feeling) {
      const id = button?.includes(':') ? button.split(':')[1]! : null;
      const answered = id
        ? await careService.respondToFollowUp(meta, user.id, id, feeling, undefined, 'WHATSAPP').catch(() => null)
        : await careService.respondToLatest(meta, user.id, feeling).catch(() => null);
      if (answered) {
        if (feeling === 'BETTER') return reply({ kind: 'text', body: "That's good to hear. I've told your doctor. Message me any time if anything changes." });
        if (feeling === 'SAME') return reply({ kind: 'text', body: "Thanks, I've told your doctor. Message me any time if anything changes or you'd like to talk to them." });
        return; // WORSE: a new consultation opened and the assistant has already replied.
      }
      if (button) return reply({ kind: 'text', body: WA_TEXT.noFollowUp });
    }

    // Everything else is part of the consultation.
    if (isCommand(text, WA_COMMANDS.newChat)) {
      const open = await repo.activeEncounter(user.id);
      if (open) await encountersService.close(patientAuth(user.id), meta, open.id, 'Patient started a new consultation on WhatsApp');
      await encountersService.start(meta, user.id, { channel: 'WHATSAPP' });
      return;
    }
    const encounterId = (await repo.activeEncounter(user.id))?.id ?? (await encountersService.start(meta, user.id, { channel: 'WHATSAPP' })).id;
    const auth = patientAuth(user.id);
    const key = `wa:${m.id}`.slice(0, 100);
    try {
      const kind = MEDIA_KIND[m.type];
      if (m.type === 'text' || (m.type === 'button' && text) || (m.type === 'interactive' && text)) {
        await encountersService.sendText(auth, meta, encounterId, { text: text || button || '', idempotencyKey: key });
      } else if (kind) {
        const media = (m.audio ?? m.image ?? m.video)!;
        const { data, mimeType } = await whatsapp().download(media.id);
        const file = { buffer: data, size: data.length, mimetype: mimeType, originalname: `whatsapp.${mimeType.split('/')[1] ?? 'bin'}` } as Express.Multer.File;
        const result = await encountersService.sendAttachment(auth, meta, encounterId, file, { kind, idempotencyKey: key });
        const caption = m.image?.caption ?? m.video?.caption;
        if (caption) await encountersService.sendText(auth, meta, encounterId, { text: caption, idempotencyKey: `${key}:caption`.slice(0, 100) });
        // They spoke: answer out loud too, when SmartDoc has a voice for their language.
        if (kind === 'voice' && result.aiMessage && getTts().name !== 'none') {
          const audio = await encountersService.speech(auth, meta, encounterId, result.aiMessage.id).catch(() => null);
          if (audio) await reply({ kind: 'media', media: 'audio', link: audio.url });
        }
      } else {
        await reply({ kind: 'text', body: WA_TEXT.unsupported });
      }
    } catch (err) {
      if (err instanceof AppError && err.status < 500) return reply({ kind: 'text', body: err.message });
      throw err;
    }
  },
};

function followUpAnswer(button: string | null, text: string): Feeling | null {
  if (button?.startsWith(`${WA_BUTTONS.better}:`) || isCommand(text, WA_COMMANDS.better)) return 'BETTER';
  if (button?.startsWith(`${WA_BUTTONS.same}:`) || isCommand(text, WA_COMMANDS.same)) return 'SAME';
  if (button?.startsWith(`${WA_BUTTONS.worse}:`) || isCommand(text, WA_COMMANDS.worse)) return 'WORSE';
  return null;
}
