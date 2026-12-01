import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { Prisma } from '@prisma/client';
import multer from 'multer';
import { logger } from '../utils/logger.js';
import { reportError } from '../integrations/sentry.js';
import { AppError, notFound } from './app-error.js';

/**
 * Express error middleware: the single place where thrown errors become HTTP responses. Known errors keep their
 * status and code; validation, upload, unique-constraint and JSON errors get friendly messages; anything else is
 * logged and answered with a generic 500 that never leaks internals.
 */
export const notFoundHandler: RequestHandler = (_req, _res, next) => next(notFound('Route'));

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof AppError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Some fields are invalid',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
    return;
  }
  if (err instanceof multer.MulterError) {
    const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large' : err.message;
    res.status(400).json({ error: { code: 'UPLOAD_ERROR', message } });
    return;
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    res.status(409).json({ error: { code: 'CONFLICT', message: 'A record with these details already exists' } });
    return;
  }
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'BAD_JSON', message: 'Malformed JSON body' } });
    return;
  }
  // Unexpected: log it in full (with the request id), report it to Sentry, and give the client only the request id.
  const requestId = typeof req.id === 'string' ? req.id : undefined;
  const user = req.auth ? { id: req.auth.userId, role: req.auth.role } : null;
  (req.log ?? logger).error({ err, requestId, path: req.path, method: req.method, userId: user?.id }, 'Unhandled error');
  reportError(err, { requestId, method: req.method, path: req.route?.path ? `${req.baseUrl}${req.route.path}` : req.path, user });
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong. If it keeps happening, contact support with this reference.', requestId } });
};
