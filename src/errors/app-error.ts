/**
 * Application errors. Services throw these; the error-handler middleware turns them into the API's error shape:
 * `{ error: { code, message, details? } }`.
 */

export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, 'BAD_REQUEST', message, details);
export const unauthorized = (message = 'Authentication required') => new AppError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = 'You do not have permission to do this') => new AppError(403, 'FORBIDDEN', message);
// For resources the caller may not know exist, prefer 404 over 403 so we don't confirm existence.
export const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (message: string) => new AppError(409, 'CONFLICT', message);
export const unavailable = (code: string, message: string) => new AppError(503, code, message);
export const tooMany = (message = 'Too many attempts. Please try again later.') => new AppError(429, 'RATE_LIMITED', message);
