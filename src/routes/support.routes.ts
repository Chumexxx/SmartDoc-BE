import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { otpLimiter } from '../middleware/rate-limit.middleware.js';
import { memoryUpload } from '../integrations/storage.js';
import { ATTACHMENT_MAX_MB } from '../config/support.config.js';
import { supportController as c } from '../controllers/support.controller.js';
import { contactForm, emergencyCheck, myTicket, myTickets, openTicket, publicReply, publicTicket, rateTicket, replyToTicket, resolveTicket, supportContext, supportInfo, uploadSupportFile } from '../dtos/support.dto.js';

/**
 * Contact & support for everyone: signed-in users (any role) open and follow tickets in the app; people without an
 * account (or who can't sign in) use the public contact form and follow their request through a private link.
 */
export const supportRouter = Router();
const M = '/support';
const tags = ['Support'];

defineRoute(supportRouter, M, {
  ...supportInfo,
  method: 'get',
  path: '/info',
  tags,
  public: true,
  summary: 'Contact details, opening hours, request categories and response targets',
  handler: c.info,
});

defineRoute(supportRouter, M, {
  ...supportContext,
  method: 'get',
  path: '/context',
  tags,
  summary: 'Your recent consultations and payments, to link to a new request',
  handler: c.context,
});

defineRoute(supportRouter, M, {
  ...uploadSupportFile,
  method: 'post',
  path: '/attachments',
  status: 201,
  tags,
  multipart: true,
  middleware: [memoryUpload(ATTACHMENT_MAX_MB).single('file')],
  summary: `Upload a screenshot or document (image or PDF, up to ${ATTACHMENT_MAX_MB} MB) to attach to a support message`,
  handler: c.upload,
});

defineRoute(supportRouter, M, {
  ...myTickets,
  method: 'get',
  path: '/tickets',
  tags,
  summary: 'Your support requests, newest activity first',
  handler: c.list,
});

defineRoute(supportRouter, M, {
  ...openTicket,
  method: 'post',
  path: '/tickets',
  status: 201,
  tags,
  summary: 'Open a support request (optionally linked to one of your consultations or payments)',
  handler: c.open,
});

defineRoute(supportRouter, M, {
  ...myTicket,
  method: 'get',
  path: '/tickets/:id',
  tags,
  summary: 'One of your support requests with the conversation',
  handler: c.get,
});

defineRoute(supportRouter, M, {
  ...replyToTicket,
  method: 'post',
  path: '/tickets/:id/messages',
  tags,
  summary: 'Reply on your request (replying to a resolved request within 14 days reopens it)',
  handler: c.reply,
});

defineRoute(supportRouter, M, {
  ...resolveTicket,
  method: 'post',
  path: '/tickets/:id/resolve',
  tags,
  summary: 'Mark your request as resolved',
  handler: c.resolve,
});

defineRoute(supportRouter, M, {
  ...rateTicket,
  method: 'post',
  path: '/tickets/:id/rating',
  tags,
  summary: 'Rate how we handled a resolved request (once)',
  handler: c.rate,
});

defineRoute(supportRouter, M, {
  ...contactForm,
  method: 'post',
  path: '/contact',
  status: 201,
  tags,
  public: true,
  middleware: [otpLimiter],
  summary: 'Contact SmartDoc without signing in. You get a reference and a private link to follow the request.',
  handler: c.contact,
});

defineRoute(supportRouter, M, {
  ...publicTicket,
  method: 'get',
  path: '/public/:reference',
  tags,
  public: true,
  middleware: [otpLimiter],
  summary: 'Follow a contact-form request with its private link (send the token in X-Support-Token)',
  handler: c.publicGet,
});

defineRoute(supportRouter, M, {
  ...publicReply,
  method: 'post',
  path: '/public/:reference/messages',
  tags,
  public: true,
  middleware: [otpLimiter],
  summary: 'Reply on a contact-form request with its private link',
  handler: c.publicReply,
});

defineRoute(supportRouter, M, {
  ...emergencyCheck,
  method: 'post',
  path: '/check',
  tags,
  public: true,
  summary: 'Check a draft message: is it a medical emergency (support can’t help with those)?',
  handler: c.check,
});
