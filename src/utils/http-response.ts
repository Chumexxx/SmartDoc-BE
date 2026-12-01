import type { Response } from 'express';

/** Send private bytes inline (never cached, never sniffed). */
export function sendFile(res: Response, f: { mimeType: string; data: Buffer; filename?: string }) {
  res.setHeader('Content-Type', f.mimeType);
  res.setHeader('Content-Length', f.data.length.toString());
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', f.filename ? `inline; filename="${f.filename}"` : 'inline');
  res.end(f.data);
}

/** Send JSON as a download. */
export function sendJsonDownload(res: Response, filename: string, data: unknown) {
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.json(data);
}
