import { Router } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { env } from '../../config/env.js';
import { defineRoute, idParam, okResponse, pageQuery, paginate } from '../../core/http/define-route.js';
import { badRequest, forbidden } from '../../core/errors/app-error.js';
import { aiLimiter } from '../../core/http/rate-limit.js';
import { isEncounterParticipant, loadAccessibleEncounter } from '../../core/access/policies.js';
import { audit } from '../audit/audit.service.js';
import { emitToEncounter } from '../../realtime/socket.js';
import { runIntake } from '../ai/ai.service.js';
import { getStt } from '../ai/stt.client.js';
import { requestDoctor } from '../handoffs/handoff.service.js';
import { AUDIO_TYPES, IMAGE_TYPES, VIDEO_TYPES, memoryUpload, putObject, sniffType } from '../files/storage.service.js';

const MAX_MB = { voice: 15, image: 15, video: 50 } as const;
import { languageEnum } from '../users/user.dto.js';
import { postMessage, systemMessage } from './message.service.js';
import {
  encounterPeopleInclude,
  encounterStatusEnum,
  encounterSummaryDto,
  messageDto,
  toEncounterSummary,
  toMessageDto,
  toTriageDto,
  triageDto,
} from './encounter.dto.js';

export const encountersRouter = Router();
const M = '/encounters';

const GREETING: Record<string, string> = {
  en: "Hello, I'm SmartDoc's assistant. Tell me what's bothering you, in your own words — you can type or send a voice note. If this is an emergency, go to the nearest hospital or call 112.",
  pcm: 'How far, I be SmartDoc assistant. Tell me wetin dey worry you — you fit type or send voice note. If na emergency, go nearest hospital or call 112.',
  yo: 'Ẹ n lẹ, emi ni oluranlọwọ SmartDoc. Sọ ohun ti n yọ ọ lẹnu fun mi — o le kọ tabi fi ohun ranṣẹ. Ti o ba jẹ pajawiri, lọ si ile-iwosan to sunmọ tabi pe 112.',
  ha: 'Sannu, ni ne mataimakin SmartDoc. Faɗa mini abin da ke damunka — za ka iya rubutu ko aika saƙon murya. Idan gaggawa ce, je asibiti mafi kusa ko ka kira 112.',
  ig: 'Ndewo, abụ m onye inyeaka SmartDoc. Gwa m ihe na-enye gị nsogbu — ị nwere ike ide ma ọ bụ zipu ozi olu. Ọ bụrụ ihe mberede, gaa ụlọ ọgwụ kacha nso ma ọ bụ kpọọ 112.',
};
// ⚠️ Machine-drafted translations; to be reviewed by native speakers.

const encounterDetailDto = encounterSummaryDto.extend({
  latestTriage: triageDto.nullable(),
  payment: z.object({ status: z.enum(['PENDING', 'SUCCESS', 'FAILED', 'WAIVED']), amountKobo: z.number(), reference: z.string() }).nullable(),
  feeKobo: z.number().nullable(),
  closedAt: z.string().nullable(),
  canMessage: z.boolean(),
});

async function detail(encounterId: string, viewerId: string) {
  const e = await prisma.encounter.findUniqueOrThrow({
    where: { id: encounterId },
    include: {
      ...encounterPeopleInclude,
      triages: { orderBy: { createdAt: 'desc' }, take: 1 },
      payments: { orderBy: { createdAt: 'desc' }, take: 1 },
      hospital: { select: { consultationFeeKobo: true } },
    },
  });
  const isPatient = e.patientId === viewerId;
  const isDoctor = e.doctorId === viewerId;
  const canMessage = e.status !== 'CLOSED' && (isPatient || (isDoctor && e.status === 'WITH_DOCTOR'));
  const payment = e.payments[0];
  return {
    ...toEncounterSummary(e),
    latestTriage: e.triages[0] ? toTriageDto(e.triages[0]) : null,
    payment: payment ? { status: payment.status, amountKobo: payment.amountKobo, reference: payment.reference } : null,
    feeKobo: e.status === 'AWAITING_PAYMENT' ? (e.hospital?.consultationFeeKobo ?? env.DEFAULT_CONSULTATION_FEE_KOBO) : null,
    closedAt: e.closedAt?.toISOString() ?? null,
    canMessage,
  };
}

defineRoute(encountersRouter, M, {
  method: 'post',
  path: '',
  summary: 'Start a new consultation with the AI assistant',
  tags: ['Encounters'],
  permissions: ['encounters:create'],
  status: 201,
  body: z.object({ channel: z.enum(['WEB', 'MOBILE']).default('WEB'), language: languageEnum.optional() }).strict(),
  response: encounterDetailDto,
  handler: async ({ auth, body, req }) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
    const language = body.language ?? user.preferredLanguage;
    const open = await prisma.encounter.count({ where: { patientId: auth.userId, status: { not: 'CLOSED' } } });
    if (open >= 5) throw badRequest('You have several open consultations. Close one before starting another.');
    const e = await prisma.encounter.create({ data: { patientId: auth.userId, channel: body.channel, language } });
    await postMessage({ encounterId: e.id, senderType: 'AI', text: GREETING[language] ?? GREETING.en! });
    await audit(req, { action: 'encounter.create', resourceType: 'encounter', resourceId: e.id, patientId: auth.userId });
    return detail(e.id, auth.userId);
  },
});

defineRoute(encountersRouter, M, {
  method: 'get',
  path: '',
  summary: 'Your consultations (patients: your own; doctors: those assigned to you)',
  tags: ['Encounters'],
  permissions: ['encounters:read'],
  query: pageQuery.extend({ status: encounterStatusEnum.optional(), active: z.coerce.boolean().optional() }),
  response: z.array(encounterSummaryDto),
  handler: async ({ auth, query }) => {
    const owner: Prisma.EncounterWhereInput =
      auth.role === 'PATIENT' ? { patientId: auth.userId } : auth.role === 'DOCTOR' ? { doctorId: auth.userId } : { id: '00000000-0000-0000-0000-000000000000' };
    const rows = await prisma.encounter.findMany({
      where: {
        ...owner,
        ...(query.status ? { status: query.status } : {}),
        ...(query.active === true ? { status: { not: 'CLOSED' } } : query.active === false ? { status: 'CLOSED' } : {}),
      },
      include: encounterPeopleInclude,
      orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
      ...paginate(query),
    });
    return rows.map(toEncounterSummary);
  },
});

defineRoute(encountersRouter, M, {
  method: 'get',
  path: '/:id',
  summary: 'One consultation',
  tags: ['Encounters'],
  permissions: ['encounters:read'],
  params: idParam,
  response: encounterDetailDto,
  handler: async ({ auth, params, req }) => {
    const e = await loadAccessibleEncounter(auth, params.id);
    await audit(req, { action: 'encounter.read', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return detail(e.id, auth.userId);
  },
});

defineRoute(encountersRouter, M, {
  method: 'get',
  path: '/:id/messages',
  summary: 'Messages in a consultation, oldest first. Use `after` to fetch only newer ones.',
  tags: ['Encounters'],
  permissions: ['encounters:read'],
  params: idParam,
  query: z.object({ after: z.iso.datetime().optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }),
  response: z.array(messageDto),
  handler: async ({ auth, params, query, req }) => {
    const e = await loadAccessibleEncounter(auth, params.id);
    const rows = await prisma.message.findMany({
      where: { encounterId: e.id, ...(query.after ? { createdAt: { gt: new Date(query.after) } } : {}) },
      include: { attachment: true },
      orderBy: { createdAt: 'asc' },
      take: query.limit,
    });
    await audit(req, { action: 'encounter.messages.read', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return rows.map(toMessageDto);
  },
});

const sendResult = z.object({
  message: messageDto,
  aiMessage: messageDto.nullable(),
  emergency: z.boolean(),
  triageLevel: z.enum(['RED', 'ORANGE', 'YELLOW', 'GREEN']).nullable(),
});

async function assertCanPost(auth: { userId: string }, e: { patientId: string; doctorId: string | null; status: string }) {
  if (e.status === 'CLOSED') throw badRequest('This consultation is closed');
  if (e.doctorId === auth.userId && e.status !== 'WITH_DOCTOR') throw forbidden('The consultation opens once payment is complete');
}

defineRoute(encountersRouter, M, {
  method: 'post',
  path: '/:id/messages',
  summary: 'Send a text message. While no doctor has joined, the AI replies in `aiMessage`.',
  tags: ['Encounters'],
  permissions: ['encounters:message'],
  middleware: [aiLimiter],
  params: idParam,
  body: z.object({ text: z.string().trim().min(1).max(4000), idempotencyKey: z.string().min(8).max(100).optional() }).strict(),
  response: sendResult,
  handler: async ({ auth, params, body, req }) => {
    const e = await loadAccessibleEncounter(auth, params.id);
    if (!isEncounterParticipant(auth, e)) throw forbidden();
    await assertCanPost(auth, e);
    const isPatient = e.patientId === auth.userId;

    if (body.idempotencyKey) {
      const dup = await prisma.message.findUnique({ where: { encounterId_idempotencyKey: { encounterId: e.id, idempotencyKey: body.idempotencyKey } }, include: { attachment: true } });
      if (dup) return { message: toMessageDto(dup), aiMessage: null, emergency: false, triageLevel: e.triageLevel };
    }

    const message = await postMessage({
      encounterId: e.id,
      senderType: isPatient ? 'PATIENT' : 'DOCTOR',
      senderId: auth.userId,
      text: body.text,
      idempotencyKey: body.idempotencyKey,
    });
    await audit(req, { action: 'encounter.message.create', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });

    if (!isPatient) return { message, aiMessage: null, emergency: false, triageLevel: e.triageLevel };
    const outcome = await runIntake(e.id, body.text);
    return { message, aiMessage: outcome.aiMessage, emergency: outcome.emergency, triageLevel: outcome.triageLevel };
  },
});

defineRoute(encountersRouter, M, {
  method: 'post',
  path: '/:id/attachments',
  summary: 'Send a voice note, photo or video (multipart: file, kind=voice|image|video, durationSec, idempotencyKey). Limits: voice/photo 15 MB, video 50 MB.',
  tags: ['Encounters'],
  permissions: ['encounters:message'],
  middleware: [aiLimiter, memoryUpload(MAX_MB.video).single('file')],
  params: idParam,
  multipart: true,
  body: z.object({
    kind: z.enum(['voice', 'image', 'video']),
    durationSec: z.coerce.number().int().min(0).max(600).optional(),
    idempotencyKey: z.string().min(8).max(100).optional(),
  }),
  response: sendResult,
  handler: async ({ auth, params, body, req }) => {
    const e = await loadAccessibleEncounter(auth, params.id);
    if (!isEncounterParticipant(auth, e)) throw forbidden();
    await assertCanPost(auth, e);
    if (!req.file) throw badRequest('Attach a file');
    if (body.idempotencyKey) {
      const dup = await prisma.message.findUnique({ where: { encounterId_idempotencyKey: { encounterId: e.id, idempotencyKey: body.idempotencyKey } }, include: { attachment: true } });
      if (dup) return { message: toMessageDto(dup), aiMessage: null, emergency: false, triageLevel: e.triageLevel };
    }

    if (req.file.size > MAX_MB[body.kind] * 1024 * 1024) throw badRequest(`This ${body.kind === 'image' ? 'photo' : body.kind === 'voice' ? 'voice note' : 'video'} is too large (max ${MAX_MB[body.kind]} MB)`);
    const mimeType = await sniffType(req.file, body.kind === 'voice' ? AUDIO_TYPES : body.kind === 'video' ? VIDEO_TYPES : IMAGE_TYPES);
    const storageKey = await putObject(req.file.buffer);
    const attachment = await prisma.attachment.create({
      data: { ownerId: auth.userId, encounterId: e.id, storageKey, mimeType, sizeBytes: req.file.size, durationSec: body.durationSec },
    });
    const isPatient = e.patientId === auth.userId;
    const transcript = body.kind === 'voice' ? await getStt().transcribe(req.file.buffer, mimeType, e.language).catch(() => null) : null;
    const message = await postMessage({
      encounterId: e.id,
      senderType: isPatient ? 'PATIENT' : 'DOCTOR',
      senderId: auth.userId,
      type: body.kind === 'voice' ? 'VOICE_NOTE' : body.kind === 'video' ? 'VIDEO' : 'IMAGE',
      transcript,
      attachmentId: attachment.id,
      idempotencyKey: body.idempotencyKey,
    });
    await audit(req, { action: 'encounter.attachment.create', resourceType: 'attachment', resourceId: attachment.id, patientId: e.patientId });

    if (!isPatient) return { message, aiMessage: null, emergency: false, triageLevel: e.triageLevel };
    const outcome = await runIntake(e.id, transcript);
    return { message, aiMessage: outcome.aiMessage, emergency: outcome.emergency, triageLevel: outcome.triageLevel };
  },
});

defineRoute(encountersRouter, M, {
  method: 'post',
  path: '/:id/read',
  summary: 'Mark the other side’s messages as read',
  tags: ['Encounters'],
  permissions: ['encounters:read'],
  params: idParam,
  response: okResponse,
  handler: async ({ auth, params }) => {
    const e = await loadAccessibleEncounter(auth, params.id);
    if (!isEncounterParticipant(auth, e)) return { ok: true as const };
    const now = new Date();
    await prisma.message.updateMany({
      where: { encounterId: e.id, readAt: null, OR: [{ senderId: null }, { senderId: { not: auth.userId } }] },
      data: { readAt: now },
    });
    emitToEncounter(e.id, 'message:read', { encounterId: e.id, readerId: auth.userId, at: now.toISOString() });
    return { ok: true as const };
  },
});

defineRoute(encountersRouter, M, {
  method: 'post',
  path: '/:id/request-doctor',
  summary: 'Ask for a human doctor now',
  tags: ['Encounters'],
  permissions: ['encounters:request-doctor'],
  params: idParam,
  response: okResponse,
  handler: async ({ auth, params, req }) => {
    const e = await loadAccessibleEncounter(auth, params.id);
    if (e.patientId !== auth.userId) throw forbidden();
    if (e.status !== 'AI_INTAKE') throw badRequest('A doctor has already been requested');
    await requestDoctor(e, e.triageLevel ?? 'GREEN', 'Patient asked for a doctor');
    await systemMessage(e.id, "We're finding a doctor for you. You'll be notified when they join.");
    await audit(req, { action: 'encounter.request_doctor', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return { ok: true as const };
  },
});

defineRoute(encountersRouter, M, {
  method: 'post',
  path: '/:id/close',
  summary: 'Close a consultation (patient or the assigned doctor)',
  tags: ['Encounters'],
  permissions: ['encounters:close'],
  params: idParam,
  body: z.object({ reason: z.string().trim().max(300).optional() }).strict(),
  response: okResponse,
  handler: async ({ auth, params, body, req }) => {
    const e = await loadAccessibleEncounter(auth, params.id);
    if (!isEncounterParticipant(auth, e)) throw forbidden();
    if (e.status === 'CLOSED') return { ok: true as const };
    await prisma.$transaction([
      prisma.encounter.update({ where: { id: e.id }, data: { status: 'CLOSED', closedAt: new Date(), closedReason: body.reason } }),
      prisma.handoff.updateMany({ where: { encounterId: e.id, status: { in: ['PENDING', 'ESCALATED'] } }, data: { status: 'CANCELLED' } }),
    ]);
    await systemMessage(e.id, e.patientId === auth.userId ? 'You closed this consultation.' : 'The doctor closed this consultation.');
    emitToEncounter(e.id, 'encounter:updated', { id: e.id, status: 'CLOSED' });
    await audit(req, { action: 'encounter.close', resourceType: 'encounter', resourceId: e.id, patientId: e.patientId });
    return { ok: true as const };
  },
});

// Exported so the clinical routes can return the same shape.
export { detail as encounterDetail, encounterDetailDto };
