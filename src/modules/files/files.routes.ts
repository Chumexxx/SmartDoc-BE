import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../core/database/prisma.js';
import { defineRoute, idParam } from '../../core/http/define-route.js';
import { notFound, forbidden } from '../../core/errors/app-error.js';
import { canAccessEncounter, activeHospitalIds } from '../../core/access/policies.js';
import type { AuthContext } from '../../middleware/auth.middleware.js';
import { audit } from '../audit/audit.service.js';
import { getObject, signFileUrl, verifyFileSignature } from './storage.service.js';

export const filesRouter = Router();
const M = '/files';

async function canAccessAttachment(auth: AuthContext, attachmentId: string) {
  const a = await prisma.attachment.findUnique({ where: { id: attachmentId }, include: { encounter: true, supportMessage: { select: { ticket: { select: { userId: true } } } } } });
  if (!a) return null;
  // Support attachments: the requester and SmartDoc support staff.
  if (a.supportMessage) return a.supportMessage.ticket.userId === auth.userId || auth.role === 'ADMIN' || auth.role === 'SUPER_ADMIN' ? a : null;
  if (a.encounter && (await canAccessEncounter(auth, a.encounter))) return a;
  if (a.hospitalId) {
    if (auth.role === 'ADMIN' || auth.role === 'SUPER_ADMIN') return a; // admins review hospital accreditation documents
    if ((await activeHospitalIds(auth.userId)).includes(a.hospitalId)) return a;
  }
  if (!a.encounter && !a.hospitalId && a.ownerId === auth.userId) return a;
  return null;
}

defineRoute(filesRouter, M, {
  method: 'get',
  path: '/:id/url',
  summary: 'Get a short-lived download link for a file you are allowed to see',
  tags: ['Files'],
  params: idParam,
  response: z.object({ url: z.string(), expiresAt: z.string() }),
  handler: async ({ auth, params }) => {
    const a = await canAccessAttachment(auth, params.id);
    if (!a) throw notFound('File');
    return signFileUrl(a.id, auth.userId);
  },
});

defineRoute(filesRouter, M, {
  method: 'get',
  path: '/:id/content',
  summary: 'Download a file using a signed link',
  tags: ['Files'],
  public: true,
  params: idParam,
  query: z.object({ u: z.uuid(), exp: z.coerce.number().int(), sig: z.string().min(10) }),
  handler: async ({ params, query, req, res }) => {
    if (!verifyFileSignature(params.id, query.u, query.exp, query.sig)) throw forbidden('This link has expired');
    const a = await prisma.attachment.findUnique({ where: { id: params.id }, include: { encounter: { select: { patientId: true } } } });
    if (!a) throw notFound('File');
    const data = await getObject(a.storageKey);
    const actor = await prisma.user.findUnique({ where: { id: query.u }, select: { role: true } });
    await audit(req, { action: 'file.download', resourceType: 'attachment', resourceId: a.id, patientId: a.encounter?.patientId ?? null }, actor ? { userId: query.u, role: actor.role } : null);
    res.setHeader('Content-Type', a.mimeType);
    res.setHeader('Content-Length', data.length.toString());
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');
    res.end(data);
  },
});
