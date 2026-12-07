import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { aiLimiter } from '../middleware/rate-limit.middleware.js';
import { memoryUpload } from '../integrations/storage.js';
import { encountersController as c } from '../controllers/encounters.controller.js';
import { MEDIA_MAX_MB } from '../models/encounters.model.js';
import { setChatLanguage, messageSpeech, voiceCapabilities, closeEncounter, getEncounter, listEncounters, listMessages, markRead, requestDoctorContract, sendAttachment, sendText, startEncounter } from '../dtos/encounters.dto.js';

export const encountersRouter = Router();
const M = '/encounters';
const tags = ['Encounters'];

// Before '/:id' so "voice" isn't read as a consultation id.
defineRoute(encountersRouter, M, {
  ...voiceCapabilities,
  method: 'get',
  path: '/voice',
  tags,
  permissions: ['encounters:read'],
  summary: 'Voice features available: transcription (talk to the AI) and speech (hear replies in a natural Nigerian voice)',
  handler: c.voice,
});

defineRoute(encountersRouter, M, {
  ...startEncounter,
  method: 'post',
  path: '',
  status: 201,
  tags,
  permissions: ['encounters:create'],
  summary: 'Start a new consultation with the AI assistant',
  handler: c.start,
});

defineRoute(encountersRouter, M, {
  ...listEncounters,
  method: 'get',
  path: '',
  tags,
  permissions: ['encounters:read'],
  summary: 'Your consultations (patients: your own; doctors: those assigned to you)',
  handler: c.list,
});

defineRoute(encountersRouter, M, {
  ...getEncounter,
  method: 'get',
  path: '/:id',
  tags,
  permissions: ['encounters:read'],
  summary: 'One consultation',
  handler: c.get,
});

defineRoute(encountersRouter, M, {
  ...listMessages,
  method: 'get',
  path: '/:id/messages',
  tags,
  permissions: ['encounters:read'],
  summary: 'Messages in a consultation, oldest first. Use `after` to fetch only newer ones.',
  handler: c.messages,
});

defineRoute(encountersRouter, M, {
  ...sendText,
  method: 'post',
  path: '/:id/messages',
  tags,
  permissions: ['encounters:message'],
  middleware: [aiLimiter],
  summary: 'Send a text message. While no doctor has joined, the AI replies in `aiMessage`.',
  handler: c.sendText,
});

defineRoute(encountersRouter, M, {
  ...sendAttachment,
  method: 'post',
  path: '/:id/attachments',
  tags,
  permissions: ['encounters:message'],
  multipart: true,
  middleware: [aiLimiter, memoryUpload(MEDIA_MAX_MB.video).single('file')],
  summary: 'Send a voice note, photo or video (multipart: file, kind=voice|image|video, durationSec, idempotencyKey). Limits: voice/photo 15 MB, video 50 MB.',
  handler: c.sendAttachment,
});

defineRoute(encountersRouter, M, {
  ...messageSpeech,
  method: 'post',
  path: '/:id/messages/:messageId/speech',
  tags,
  permissions: ['encounters:read'],
  middleware: [aiLimiter],
  summary: 'Read a reply aloud: returns a short-lived link to the audio (503 SPEECH_UNAVAILABLE when no voice provider is set; use the device voice)',
  handler: c.speech,
});

defineRoute(encountersRouter, M, {
  ...markRead,
  method: 'post',
  path: '/:id/read',
  tags,
  permissions: ['encounters:read'],
  summary: 'Mark the other side’s messages as read',
  handler: c.markRead,
});

defineRoute(encountersRouter, M, {
  ...setChatLanguage,
  method: 'post',
  path: '/:id/language',
  tags,
  permissions: ['encounters:message'],
  summary: 'Patients: choose the language the assistant replies in (the app itself stays in English)',
  handler: c.setLanguage,
});

defineRoute(encountersRouter, M, {
  ...requestDoctorContract,
  method: 'post',
  path: '/:id/request-doctor',
  tags,
  permissions: ['encounters:request-doctor'],
  summary: 'Ask for a human doctor now',
  handler: c.requestDoctor,
});

defineRoute(encountersRouter, M, {
  ...closeEncounter,
  method: 'post',
  path: '/:id/close',
  tags,
  permissions: ['encounters:close'],
  summary: 'Close a consultation (patient or the assigned doctor)',
  handler: c.close,
});
