import type { Response } from 'express';

/** Parse a single "bytes=start-end" Range header. Returns null for no / unsupported / unsatisfiable ranges. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null; // multi-range or malformed: send the whole file
  let start: number;
  let end: number;
  if (!m[1]) {
    // "bytes=-N": the last N bytes
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}

/**
 * Send private bytes inline (never cached, never sniffed). Supports byte ranges, which Safari / iOS need to play
 * audio and video at all and every browser uses for seeking.
 */
export function sendFile(res: Response, f: { mimeType: string; data: Buffer; filename?: string }, rangeHeader?: string) {
  res.setHeader('Content-Type', f.mimeType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', f.filename ? `inline; filename="${f.filename}"` : 'inline');
  const range = parseRange(rangeHeader, f.data.length);
  if (range === 'invalid') {
    res.status(416).setHeader('Content-Range', `bytes */${f.data.length}`);
    res.end();
    return;
  }
  if (range) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${f.data.length}`);
    res.setHeader('Content-Length', String(range.end - range.start + 1));
    res.end(f.data.subarray(range.start, range.end + 1));
    return;
  }
  res.setHeader('Content-Length', f.data.length.toString());
  res.end(f.data);
}

/**
 * Media behind a signed link is embedded by the web and mobile apps, which run on another origin than the API
 * (another port locally, app. vs api. in production). The signature, not the origin, controls access, so these
 * responses opt out of helmet's same-origin resource policy.
 */
export function allowCrossOriginEmbedding(res: Response) {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
}

/** Send JSON as a download. */
export function sendJsonDownload(res: Response, filename: string, data: unknown) {
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.json(data);
}
