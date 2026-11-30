import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createPatient, createPlatformAdmin } from './helpers.js';
import { prisma } from '../src/core/database/prisma.js';
import { sentEmails } from '../src/integrations/email.js';
import { escalateSupport, tidySupport } from '../src/modules/support/support.service.js';
import { autoPriority, redactSensitive, renderTemplate } from '../src/modules/support/support.rules.js';
import { seedHelpContent } from '../src/modules/help/help.content.js';

let admin: { token: string; id: string };
beforeAll(async () => {
  admin = await createPlatformAdmin('ADMIN');
  await seedHelpContent(admin.id);
});

const open = (token: string, body: Record<string, unknown>) => api().post('/api/v1/support/tickets').set(bearer(token)).send(body);
const PNG = Buffer.from('89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C4890000000D4944415478DA63F8FFFF3F0005FE02FEA7D605A40000000049454E44AE426082', 'hex');

describe('support text rules', () => {
  it('sets priority from the category and words, and spots emergencies', () => {
    expect(autoPriority('PAYMENT', 'I was charged twice for one consultation')).toBe('HIGH');
    expect(autoPriority('ACCOUNT', 'My account was hacked')).toBe('URGENT');
    expect(autoPriority('TECHNICAL', 'my husband has chest pain')).toBe('URGENT');
    expect(autoPriority('FEEDBACK', 'love the app')).toBe('LOW');
    expect(autoPriority('TECHNICAL', 'the app is slow')).toBe('NORMAL');
    expect(autoPriority('TECHNICAL', 'firewall issue')).toBe('NORMAL'); // whole words only
  });
  it('removes card numbers and codes, and fills placeholders', () => {
    expect(redactSensitive('card 4111 1111 1111 1111, my otp is 123456')).toBe('card [removed], my otp is [removed]');
    expect(renderTemplate('Hi {{first_name}}, ref {{reference}} {{unknown}}', { reference: 'SD-ABC123' })).toBe('Hi there, ref SD-ABC123 {{unknown}}');
  });
});

describe('requesters', () => {
  it('opens a request linked to their own payment; the email has the reference but never the message', async () => {
    const p = await createPatient();
    const pay = await prisma.payment.create({ data: { userId: p.id, amountKobo: 300000, reference: `ref_${Date.now()}`, status: 'SUCCESS', paidAt: new Date() } });
    const r = await open(p.token, { subject: 'Charged twice', category: 'PAYMENT', message: 'I was charged twice. Card 5399 8312 3456 7890', paymentId: pay.id }).expect(201);
    expect(r.body.reference).toMatch(/^SD-[A-Z2-9]{6}$/);
    expect(r.body.sla).toMatchObject({ state: 'on_track' });
    expect(r.body.payment.id).toBe(pay.id);
    expect(r.body.messages[0].body).toContain('[removed]');
    const t = await prisma.supportTicket.findUniqueOrThrow({ where: { id: r.body.id } });
    expect(t.priority).toBe('HIGH');
    const mail = [...sentEmails].reverse().find((m) => m.to === p.email)!;
    expect(mail.subject).toContain(r.body.reference);
    expect(mail.text).not.toContain('charged twice');

    const other = await createPatient();
    await open(other.token, { subject: 'Not mine', category: 'PAYMENT', message: 'testing link', paymentId: pay.id }).expect(400);
    await api().get(`/api/v1/support/tickets/${r.body.id}`).set(bearer(other.token)).expect(404);
  });

  it('tells someone describing an emergency to call 112, and marks it urgent', async () => {
    const p = await createPatient();
    const r = await open(p.token, { subject: 'Help', category: 'OTHER', message: 'My mother is unconscious and not breathing' }).expect(201);
    expect(r.body.emergency).toBe(true);
    expect(r.body.messages.some((m: { author: string; body: string }) => m.author === 'system' && m.body.includes('112'))).toBe(true);
    expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id: r.body.id } })).priority).toBe('URGENT');
    expect((await api().post('/api/v1/support/check').send({ text: 'having a seizure' }).expect(200)).body.emergency).toBe(true);
  });

  it('attaches a screenshot that only the requester and support can open', async () => {
    const p = await createPatient();
    const up = await api().post('/api/v1/support/attachments').set(bearer(p.token)).attach('file', PNG, 'shot.png').expect(201);
    const r = await open(p.token, { subject: 'Upload fails', category: 'TECHNICAL', message: 'See screenshot', attachmentIds: [up.body.id] }).expect(201);
    expect(r.body.messages[0].attachments[0].id).toBe(up.body.id);
    await api().get(`/api/v1/files/${up.body.id}/url`).set(bearer(p.token)).expect(200);
    await api().get(`/api/v1/files/${up.body.id}/url`).set(bearer(admin.token)).expect(200);
    const other = await createPatient();
    await api().get(`/api/v1/files/${up.body.id}/url`).set(bearer(other.token)).expect(404);
  });
});

describe('the support desk', () => {
  it('replies, keeps internal notes private, and follows the request through to a rating', async () => {
    const p = await createPatient();
    const t = (await open(p.token, { subject: 'Cannot upload photo', category: 'TECHNICAL', message: 'The upload spins forever' }).expect(201)).body;

    const q = await api().get(`/api/v1/admin/support/tickets?view=unassigned&q=${t.reference}`).set(bearer(admin.token)).expect(200);
    expect(q.body.items.some((x: { id: string }) => x.id === t.id)).toBe(true);
    expect(q.body.counts.unassigned).toBeGreaterThan(0);

    await api().post(`/api/v1/admin/support/tickets/${t.id}/notes`).set(bearer(admin.token)).send({ body: 'Probably the CDN; check logs' }).expect(200);
    const d = await api().post(`/api/v1/admin/support/tickets/${t.id}/reply`).set(bearer(admin.token)).send({ body: 'Could you try again on Wi-Fi?' }).expect(200);
    expect(d.body).toMatchObject({ status: 'WAITING_ON_USER', assignee: { id: admin.id } });
    expect(d.body.firstResponseAt).not.toBeNull();

    const mine = await api().get(`/api/v1/support/tickets/${t.id}`).set(bearer(p.token)).expect(200);
    expect(mine.body.sla.state).toBe('waiting_on_you');
    expect(mine.body.messages.at(-1)).toMatchObject({ author: 'support', body: 'Could you try again on Wi-Fi?' });
    expect(JSON.stringify(mine.body)).not.toContain('CDN'); // internal note never shown

    await api().post(`/api/v1/support/tickets/${t.id}/messages`).set(bearer(p.token)).send({ body: 'Still failing' }).expect(200);
    expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('OPEN');

    await api().post(`/api/v1/admin/support/tickets/${t.id}/reply`).set(bearer(admin.token)).send({ body: 'Fixed on our side.', status: 'RESOLVED' }).expect(200);
    await api().post(`/api/v1/support/tickets/${t.id}/rating`).set(bearer(p.token)).send({ rating: 5, comment: 'Quick' }).expect(200);
    await api().post(`/api/v1/support/tickets/${t.id}/rating`).set(bearer(p.token)).send({ rating: 1 }).expect(409);

    // Replying on a resolved ticket reopens it, at most twice.
    await api().post(`/api/v1/support/tickets/${t.id}/messages`).set(bearer(p.token)).send({ body: 'It broke again' }).expect(200);
    let row = await prisma.supportTicket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row).toMatchObject({ status: 'OPEN', reopenedCount: 1 });
    await prisma.supportTicket.update({ where: { id: t.id }, data: { status: 'RESOLVED', resolvedAt: new Date(), reopenedCount: 2 } });
    await api().post(`/api/v1/support/tickets/${t.id}/messages`).set(bearer(p.token)).send({ body: 'Again?' }).expect(409);
    row = await prisma.supportTicket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.status).toBe('RESOLVED');
  });

  it('saved replies fill placeholders; duplicates merge; non-admins are kept out', async () => {
    const p = await createPatient();
    const a = (await open(p.token, { subject: 'Login issue', category: 'ACCOUNT', message: 'Cannot get in at all' }).expect(201)).body;
    const b = (await open(p.token, { subject: 'Login issue again', category: 'ACCOUNT', message: 'Still cannot get in' }).expect(201)).body;

    const canned = await api().get('/api/v1/admin/support/canned-replies').set(bearer(admin.token)).expect(200);
    const greet = canned.body.items.find((c: { title: string }) => c.title.startsWith('Greeting'));
    const rendered = await api().post(`/api/v1/admin/support/canned-replies/${greet.id}/render`).set(bearer(admin.token)).send({ ticketId: a.id }).expect(200);
    expect(rendered.body.body).toContain('Hi Ada');

    const m = await api().post(`/api/v1/admin/support/tickets/${b.id}/merge`).set(bearer(admin.token)).send({ intoReference: a.reference }).expect(200);
    expect(m.body.messagesMoved).toBeGreaterThan(0);
    const dup = await api().get(`/api/v1/support/tickets/${b.id}`).set(bearer(p.token)).expect(200);
    expect(dup.body.mergedInto.reference).toBe(a.reference);

    await api().get('/api/v1/admin/support/tickets').set(bearer(p.token)).expect(403);
    await api().get('/api/v1/admin/support/metrics?period=last_30').set(bearer(admin.token)).expect(200);
  });

  it('escalates tickets past their target once, and tidies stale ones', async () => {
    const p = await createPatient();
    const t = (await open(p.token, { subject: 'Slow app', category: 'TECHNICAL', message: 'Everything is slow' }).expect(201)).body;
    await prisma.supportTicket.update({ where: { id: t.id }, data: { createdAt: new Date(Date.now() - 30 * 3600_000) } });
    expect(await escalateSupport()).toBeGreaterThan(0);
    const row = await prisma.supportTicket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.escalationReason).toBe('first_response_sla_breached');
    await escalateSupport();
    expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id: t.id } })).escalatedAt).toEqual(row.escalatedAt);

    await prisma.supportTicket.update({ where: { id: t.id }, data: { status: 'WAITING_ON_USER', lastStaffMessageAt: new Date(Date.now() - 8 * 86400_000), lastUserMessageAt: new Date(Date.now() - 9 * 86400_000) } });
    await tidySupport();
    expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('RESOLVED');
  });
});

describe('public contact form', () => {
  it('needs no account, and the private link (token in a header) lets them read and reply', async () => {
    const email = `contact.${Date.now()}@example.ng`;
    await api().post('/api/v1/support/contact').send({ name: 'Tunde Bakare', email, category: 'ACCOUNT', subject: 'Cannot sign in', message: 'I lost my phone', website: 'spam' }).expect(400);
    const r = await api().post('/api/v1/support/contact').send({ name: 'Tunde Bakare', email, category: 'ACCOUNT', subject: 'Cannot sign in', message: 'I lost my phone' }).expect(201);
    const mail = [...sentEmails].reverse().find((m) => m.to === email)!;
    const token = mail.text.match(/#t=([A-Za-z0-9_-]+)/)![1]!;
    await api().get(`/api/v1/support/public/${r.body.reference}`).set('X-Support-Token', 'x'.repeat(32)).expect(404);
    const v = await api().get(`/api/v1/support/public/${r.body.reference}`).set('X-Support-Token', token).expect(200);
    expect(v.body.subject).toBe('Cannot sign in');
    await api().post(`/api/v1/support/public/${r.body.reference}/messages`).set('X-Support-Token', token).send({ body: 'My number is 0803...' }).expect(200);
  });
});

describe('help centre', () => {
  it('searches, counts what found nothing, and collects feedback', async () => {
    const home = await api().get('/api/v1/help').expect(200);
    expect(home.body.categories.length).toBeGreaterThan(3);
    const found = await api().get('/api/v1/help/articles?q=triage%20colours').expect(200);
    expect(found.body[0].slug).toBe('what-the-triage-colours-mean');
    await api().get('/api/v1/help/articles?q=zxqvbnm').expect(200);
    expect(await prisma.helpSearch.count({ where: { query: 'zxqvbnm', results: 0 } })).toBeGreaterThan(0);

    const art = await api().get('/api/v1/help/articles/two-step-verification').expect(200);
    expect(art.body.body).toContain('recovery codes');
    await api().post('/api/v1/help/articles/two-step-verification/feedback').send({ helpful: false, comment: 'Needs pictures' }).expect(200);
    const insights = await api().get('/api/v1/admin/help/insights').set(bearer(admin.token)).expect(200);
    expect(insights.body.noResults.some((n: { query: string }) => n.query === 'zxqvbnm')).toBe(true);
  });

  it('drafts stay hidden until published', async () => {
    const slug = `draft-${Date.now()}`;
    const a = await api().post('/api/v1/admin/help/articles').set(bearer(admin.token)).send({ slug, title: 'Draft article', summary: 'Not yet', body: 'Work in progress body', category: 'getting-started', audiences: ['EVERYONE'] }).expect(201);
    await api().get(`/api/v1/help/articles/${slug}`).expect(404);
    await api().patch(`/api/v1/admin/help/articles/${a.body.id}`).set(bearer(admin.token)).send({ status: 'PUBLISHED' }).expect(200);
    await api().get(`/api/v1/help/articles/${slug}`).expect(200);
    const p = await createPatient();
    await api().post('/api/v1/admin/help/articles').set(bearer(p.token)).send({ slug: `${slug}-x`, title: 'No', summary: 'No', body: 'Not allowed here', category: 'getting-started', audiences: ['EVERYONE'] }).expect(403);
  });
});
