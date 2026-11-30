import type { MembershipRole } from '@prisma/client';
import { parse } from 'csv-parse/sync';
import XLSX from 'xlsx';
import { z } from 'zod';
import { prisma } from '../../core/database/prisma.js';
import { randomToken, sha256 } from '../../core/security/crypto.js';
import { sendEmail } from '../../integrations/email.js';
import { env } from '../../config/env.js';
import { badRequest, conflict } from '../../core/errors/app-error.js';

const INVITE_TTL_DAYS = 7;

export const inviteInput = z.object({
  email: z.email().max(254).transform((v) => v.toLowerCase().trim()),
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
  role: z.enum(['ADMIN', 'DOCTOR']).default('DOCTOR'),
  specialty: z.string().trim().max(100).optional(),
});
export type InviteInput = z.output<typeof inviteInput>;

/**
 * Invitations replace the old practice of creating accounts with generated passwords and emailing
 * them in plain text. The recipient sets their own password via a single-use link.
 */
export async function createInvite(hospitalId: string, sentById: string, input: InviteInput) {
  const hospital = await prisma.hospital.findUniqueOrThrow({ where: { id: hospitalId } });
  // Someone who already has a SmartDoc account (e.g. a doctor moving from another hospital) joins with that account.
  const existing = await prisma.user.findUnique({ where: { email: input.email }, include: { memberships: { where: { hospitalId } } } });
  if (existing) {
    if (input.role === 'DOCTOR' && existing.role !== 'DOCTOR') throw badRequest(`${input.email} has a SmartDoc account that isn't a doctor account`);
    if (input.role === 'ADMIN' && existing.role !== 'HOSPITAL') throw badRequest(`${input.email} has a SmartDoc account that can't administer a hospital`);
    if (existing.memberships[0]?.active) throw conflict(`${input.email} is already part of ${hospital.name}`);
  }
  await prisma.invite.updateMany({
    where: { hospitalId, email: input.email, acceptedAt: null, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  const token = randomToken(32);
  const invite = await prisma.invite.create({
    data: {
      hospitalId,
      sentById,
      email: input.email,
      firstName: input.firstName,
      lastName: input.lastName,
      role: input.role as MembershipRole,
      specialty: input.specialty,
      tokenHash: sha256(token),
      expiresAt: new Date(Date.now() + INVITE_TTL_DAYS * 86400_000),
    },
  });
  const roleLabel = input.role === 'DOCTOR' ? 'a doctor' : 'an administrator';
  const action = existing
    ? `Sign in with your existing SmartDoc account and open this link to add ${hospital.name} to it (it works once and expires in ${INVITE_TTL_DAYS} days). Your licence verification carries over.`
    : `Set up your account here (the link works once and expires in ${INVITE_TTL_DAYS} days):`;
  await sendEmail({
    to: input.email,
    subject: `${hospital.name} invited you to SmartDoc`,
    text: `Hi ${input.firstName},\n\n${hospital.name} has invited you to join SmartDoc as ${roleLabel}.\n\n${action}\n${env.WEB_APP_URL}/invite/${token}\n\nIf you weren't expecting this, you can ignore this email.`,
  });
  return { invite, token };
}

const normaliseKey = (k: string) => k.trim().toLowerCase().replace(/[\s_-]+/g, '');

/** Parse a CSV or XLSX roster. Accepts columns like "First Name", "first_name", "firstname", "Email", "Specialty". */
export function parseRoster(buffer: Buffer, mimeType: string): { rows: InviteInput[]; errors: { row: number; message: string }[] } {
  let raw: Record<string, unknown>[];
  if (mimeType.includes('spreadsheetml') || mimeType.includes('ms-excel')) {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const sheet = wb.Sheets[wb.SheetNames[0]!];
    raw = sheet ? XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet) : [];
  } else {
    raw = parse(buffer, { columns: true, skip_empty_lines: true, trim: true, bom: true }) as Record<string, unknown>[];
  }
  if (raw.length > 500) throw new Error('A roster can contain at most 500 people');

  const rows: InviteInput[] = [];
  const errors: { row: number; message: string }[] = [];
  raw.forEach((r, i) => {
    const n: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) n[normaliseKey(k)] = typeof v === 'string' ? v.trim() : v;
    const role = String(n.role ?? 'doctor').toUpperCase();
    const parsed = inviteInput.safeParse({
      email: n.email ?? n.emailaddress,
      firstName: n.firstname ?? n.first,
      lastName: n.lastname ?? n.surname ?? n.last,
      role: role === 'ADMIN' ? 'ADMIN' : 'DOCTOR',
      specialty: n.specialty ?? n.specialization ?? n.speciality ?? undefined,
    });
    if (parsed.success) rows.push(parsed.data);
    else errors.push({ row: i + 2, message: parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ') });
  });
  return { rows, errors };
}
