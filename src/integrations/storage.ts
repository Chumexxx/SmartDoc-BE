import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import multer from 'multer';
import { fileTypeFromBuffer } from 'file-type';
import { env } from '../config/env.js';
import { badRequest } from '../errors/app-error.js';
import { decrypt, encrypt, hmacSha256, safeEqual } from '../security/crypto.js';

/**
 * Private file storage. Files are encrypted at rest (AES-256-GCM over base64) and never served from a
 * public path: clients get a short-lived signed URL only after an authorisation check.
 * The local driver is for development and single-server deployments; add an S3 driver behind the
 * same three functions for production object storage.
 */
const root = path.resolve(env.STORAGE_LOCAL_DIR);

export async function putObject(buffer: Buffer): Promise<string> {
  const key = `${new Date().toISOString().slice(0, 7)}/${randomUUID()}`;
  const full = path.join(root, key);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, encrypt(buffer.toString('base64')), 'utf8');
  return key;
}

export async function getObject(key: string): Promise<Buffer> {
  if (key.includes('..')) throw badRequest('Invalid key');
  const data = await readFile(path.join(root, key), 'utf8');
  return Buffer.from(decrypt(data), 'base64');
}

export async function deleteObject(key: string) {
  await unlink(path.join(root, key)).catch(() => undefined);
}

// ─── Upload validation ─────────────────────────────────────────────────────

export const AUDIO_TYPES = ['audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/x-m4a', 'audio/wav', 'audio/aac', 'video/webm', 'video/mp4'];
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'];
export const VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp', 'video/x-matroska'];
export const DOC_TYPES = ['application/pdf', ...IMAGE_TYPES];
export const ROSTER_TYPES = ['text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'];

export const memoryUpload = (maxMb: number) =>
  multer({ storage: multer.memoryStorage(), limits: { fileSize: maxMb * 1024 * 1024, files: 1 } });

/**
 * Trust the file's bytes, not the client-supplied Content-Type. CSV has no magic number, so it's
 * accepted only when declared and when the content is valid UTF-8 text.
 */
export async function sniffType(file: Express.Multer.File, allowed: string[]): Promise<string> {
  const detected = await fileTypeFromBuffer(file.buffer);
  let mime = detected?.mime as string | undefined;
  if (!mime && allowed.includes('text/csv') && /csv|text\/plain|excel/.test(file.mimetype)) {
    const text = file.buffer.toString('utf8');
    if (!text.includes('�')) mime = 'text/csv';
  }
  // Browsers record voice as WebM/MP4 containers that file-type labels as video/*; normalise.
  if (mime === 'video/webm' && file.mimetype.startsWith('audio/')) mime = 'audio/webm';
  if (mime === 'video/mp4' && file.mimetype.startsWith('audio/')) mime = 'audio/mp4';
  // WhatsApp (and Android) voice notes are Opus in an Ogg container: "audio/ogg; codecs=opus". Keep the base type.
  if (mime) mime = mime.split(';')[0]!.trim();
  if (mime === 'audio/opus') mime = 'audio/ogg';
  if (!mime || !allowed.includes(mime)) throw badRequest('This file type is not allowed');
  return mime;
}

// ─── Signed download URLs ──────────────────────────────────────────────────

const URL_TTL_SECONDS = 5 * 60;

export function signFileUrl(attachmentId: string, userId: string) {
  const exp = Math.floor(Date.now() / 1000) + URL_TTL_SECONDS;
  const sig = hmacSha256(env.FILE_URL_SECRET, `${attachmentId}.${userId}.${exp}`);
  return { url: `${env.API_PUBLIC_URL}/api/v1/files/${attachmentId}/content?u=${userId}&exp=${exp}&sig=${sig}`, expiresAt: new Date(exp * 1000).toISOString() };
}

export function verifyFileSignature(attachmentId: string, userId: string, exp: number, sig: string) {
  if (exp < Date.now() / 1000) return false;
  return safeEqual(sig, hmacSha256(env.FILE_URL_SECRET, `${attachmentId}.${userId}.${exp}`));
}
