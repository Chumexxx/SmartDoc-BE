import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

export interface OutgoingEmail {
  /** Null for people without an email address (patients who joined on WhatsApp): nothing is sent. */
  to: string | null | undefined;
  subject: string;
  text: string;
  html?: string;
}

/** Tests can inspect what would have been sent. */
export const sentEmails: (OutgoingEmail & { to: string })[] = [];

const transporter = env.SMTP_HOST
  ? nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      requireTLS: env.SMTP_PORT === 587,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } : undefined,
    })
  : null;

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Plain text → minimal branded HTML. All dynamic text is escaped. */
export function renderHtml(text: string) {
  const body = escape(text)
    .split('\n\n')
    .map((p) => `<p style="margin:0 0 14px">${p.replace(/\n/g, '<br>')}</p>`)
    .join('');
  return `<div style="font-family:Helvetica,Arial,sans-serif;font-size:15px;color:#111;max-width:520px">
<p style="font-size:20px;font-weight:800;margin:0 0 18px">SmartDoc</p>${body}
<p style="color:#666;font-size:12px;margin-top:24px">SmartDoc · Turning conversations into consultations</p></div>`;
}

/** Resend's HTTP API (https://resend.com/docs/api-reference/emails/send-email). */
async function sendWithResend(msg: { to: string; subject: string; text: string; html: string }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM, to: [msg.to], subject: msg.subject, text: msg.text, html: msg.html }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Resend failed: ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
}

export async function sendEmail(msg: OutgoingEmail) {
  if (!msg.to) return;
  const full = { ...msg, to: msg.to, html: msg.html ?? renderHtml(msg.text) };
  if (env.isTest) {
    sentEmails.push(full);
    return;
  }
  if (env.EMAIL_PROVIDER === 'resend' && env.RESEND_API_KEY) {
    await sendWithResend(full);
    return;
  }
  if (!transporter) {
    // Development: print instead of sending. Codes appear here so you can test sign-up locally.
    logger.info({ to: msg.to, subject: msg.subject }, `[dev email]\n${msg.text}`);
    return;
  }
  await transporter.sendMail({ from: env.EMAIL_FROM, ...full });
}
