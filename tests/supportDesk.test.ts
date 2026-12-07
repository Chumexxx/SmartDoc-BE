/** The admin support desk: assigning, changing status and priority, bulk actions, merging, saved replies. */
import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createPatient, createPlatformAdmin } from './helpers.js';
import { sentEmails } from '../src/integrations/email.js';
import { prisma } from '../src/database/prisma.js';

let admin: { token: string; id: string };
let colleague: { token: string; id: string };
beforeAll(async () => {
  admin = await createPlatformAdmin('ADMIN');
  colleague = await createPlatformAdmin('ADMIN');
});

const desk = (path: string) => `/api/v1/admin/support${path}`;
async function ticket(token?: string, subject = 'App keeps logging me out') {
  const p = token ? { token } : await createPatient();
  const r = await api().post('/api/v1/support/tickets').set(bearer(p.token)).send({ subject, category: 'TECHNICAL', message: 'Every time I open it' }).expect(201);
  return { ...r.body, requesterToken: p.token } as { id: string; reference: string; requesterToken: string };
}

describe('updating a ticket', () => {
  it('assigns to an admin (who is notified), changes priority and category, and unassigns', async () => {
    const t = await ticket();
    const res = await api().patch(desk(`/tickets/${t.id}`)).set(bearer(admin.token)).send({ assignedToId: colleague.id, priority: 'HIGH', category: 'ACCOUNT' }).expect(200);
    expect(res.body).toMatchObject({ priority: 'HIGH', category: 'ACCOUNT' });
    expect(JSON.stringify(res.body)).toContain(colleague.id);
    const notes = await api().get('/api/v1/me/notifications').set(bearer(colleague.token)).expect(200);
    expect(JSON.stringify(notes.body)).toContain(`${t.reference} was assigned to you`);
    await api().patch(desk(`/tickets/${t.id}`)).set(bearer(admin.token)).send({ assignedToId: null }).expect(200);
    expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id: t.id } })).assignedToId).toBeNull();
  });

  it('only active administrators can be assigned', async () => {
    const t = await ticket();
    const patient = await createPatient();
    await api().patch(desk(`/tickets/${t.id}`)).set(bearer(admin.token)).send({ assignedToId: patient.id }).expect(400);
  });

  it('resolving emails the requester; closing then reopening clears the dates', async () => {
    const p = await createPatient();
    const t = await ticket(p.token);
    sentEmails.length = 0;
    await api().patch(desk(`/tickets/${t.id}`)).set(bearer(admin.token)).send({ status: 'RESOLVED' }).expect(200);
    expect(sentEmails.some((m) => m.subject === `Your support request was resolved (${t.reference})`)).toBe(true);
    await api().patch(desk(`/tickets/${t.id}`)).set(bearer(admin.token)).send({ status: 'CLOSED' }).expect(200);
    let row = await prisma.supportTicket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.closedAt).not.toBeNull();
    expect(row.resolvedAt).not.toBeNull();
    await api().patch(desk(`/tickets/${t.id}`)).set(bearer(admin.token)).send({ status: 'OPEN' }).expect(200);
    row = await prisma.supportTicket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.closedAt).toBeNull();
    expect(row.resolvedAt).toBeNull();
  });

  it('closing a ticket that was never resolved records both dates', async () => {
    const t = await ticket();
    await api().patch(desk(`/tickets/${t.id}`)).set(bearer(admin.token)).send({ status: 'CLOSED' }).expect(200);
    const row = await prisma.supportTicket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.resolvedAt).toEqual(row.closedAt);
  });

  it('unknown tickets are 404', async () => {
    await api().patch(desk('/tickets/00000000-0000-4000-8000-000000000000')).set(bearer(admin.token)).send({ priority: 'LOW' }).expect(404);
  });
});

describe('bulk actions', () => {
  it('applies to each ticket and says which were skipped and why', async () => {
    const [a, b, c] = [await ticket(), await ticket(), await ticket()];
    await api().patch(desk(`/tickets/${c.id}`)).set(bearer(admin.token)).send({ status: 'CLOSED' }).expect(200);
    const missing = '00000000-0000-4000-8000-000000000001';
    const res = await api().post(desk('/tickets/bulk')).set(bearer(admin.token)).send({ ticketIds: [a.id, b.id, c.id, missing], action: 'resolve' }).expect(200);
    expect(res.body.updated).toBe(2);
    expect(res.body.skipped).toEqual(expect.arrayContaining([{ id: c.id, reason: 'already_closed' }, { id: missing, reason: 'not_found' }]));
  });

  it('assign, unassign and priority', async () => {
    const [a, b] = [await ticket(), await ticket()];
    const ids = [a.id, b.id];
    expect((await api().post(desk('/tickets/bulk')).set(bearer(admin.token)).send({ ticketIds: ids, action: 'assign', assignedToId: admin.id }).expect(200)).body.updated).toBe(2);
    expect(await prisma.supportTicket.count({ where: { id: { in: ids }, assignedToId: admin.id } })).toBe(2);
    await api().post(desk('/tickets/bulk')).set(bearer(admin.token)).send({ ticketIds: ids, action: 'unassign' }).expect(200);
    await api().post(desk('/tickets/bulk')).set(bearer(admin.token)).send({ ticketIds: ids, action: 'priority', priority: 'URGENT' }).expect(200);
    expect(await prisma.supportTicket.count({ where: { id: { in: ids }, assignedToId: null, priority: 'URGENT' } })).toBe(2);
    await api().post(desk('/tickets/bulk')).set(bearer(admin.token)).send({ ticketIds: ids, action: 'close' }).expect(200);
    expect(await prisma.supportTicket.count({ where: { id: { in: ids }, status: 'CLOSED' } })).toBe(2);
  });

  it('assign needs someone; priority needs a level', async () => {
    const a = await ticket();
    await api().post(desk('/tickets/bulk')).set(bearer(admin.token)).send({ ticketIds: [a.id], action: 'assign' }).expect(400);
    await api().post(desk('/tickets/bulk')).set(bearer(admin.token)).send({ ticketIds: [a.id], action: 'priority' }).expect(400);
  });

  it('merged tickets are skipped', async () => {
    const p = await createPatient();
    const [a, b] = [await ticket(p.token), await ticket(p.token)];
    await api().post(desk(`/tickets/${b.id}/merge`)).set(bearer(admin.token)).send({ intoReference: a.reference }).expect(200);
    const res = await api().post(desk('/tickets/bulk')).set(bearer(admin.token)).send({ ticketIds: [b.id], action: 'priority', priority: 'LOW' }).expect(200);
    expect(res.body.skipped).toEqual([{ id: b.id, reason: 'merged' }]);
  });
});

describe('merging', () => {
  it('refuses unknown targets, the same ticket, other people’s tickets, already-merged and closed targets', async () => {
    const p = await createPatient();
    const [a, b, c] = [await ticket(p.token), await ticket(p.token), await ticket(p.token)];
    const someoneElse = await ticket();
    const merge = (id: string, into: string) => api().post(desk(`/tickets/${id}/merge`)).set(bearer(admin.token)).send({ intoReference: into });
    await merge(a.id, 'SD-ZZZZZZ').expect(404);
    await merge('00000000-0000-4000-8000-000000000000', a.reference).expect(404);
    await merge(a.id, a.reference).expect(400);
    await merge(a.id, someoneElse.reference).expect(400);
    await merge(b.id, a.reference.toLowerCase()).expect(200);
    await merge(b.id, c.reference).expect(409);
    await api().patch(desk(`/tickets/${c.id}`)).set(bearer(admin.token)).send({ status: 'CLOSED' }).expect(200);
    await merge(a.id, c.reference).expect(409);
  });
});

describe('agents and saved replies', () => {
  it('lists administrators with how many open tickets each has', async () => {
    const t = await ticket();
    await api().patch(desk(`/tickets/${t.id}`)).set(bearer(admin.token)).send({ assignedToId: colleague.id }).expect(200);
    const res = await api().get(desk('/agents')).set(bearer(admin.token)).expect(200);
    const me = res.body.find((a: { id: string }) => a.id === colleague.id);
    expect(me.open).toBeGreaterThanOrEqual(1);
  });

  it('creates, edits, uses and deletes a saved reply', async () => {
    const created = await api().post(desk('/canned-replies')).set(bearer(admin.token)).send({ title: 'Reinstall', body: 'Hi {{first_name}}, please reinstall. Ref {{reference}}. {{agent_name}}', category: 'TECHNICAL' }).expect(201);
    expect(created.body).toMatchObject({ title: 'Reinstall', category: 'TECHNICAL' });
    const edited = await api().patch(desk(`/canned-replies/${created.body.id}`)).set(bearer(admin.token)).send({ title: 'Reinstall the app' }).expect(200);
    expect(edited.body.title).toBe('Reinstall the app');
    const list = await api().get(desk('/canned-replies?category=TECHNICAL&q=reinstall')).set(bearer(admin.token)).expect(200);
    expect(list.body.items.map((i: { id: string }) => i.id)).toContain(created.body.id);
    const t = await ticket();
    const rendered = await api().post(desk(`/canned-replies/${created.body.id}/render`)).set(bearer(admin.token)).send({ ticketId: t.id }).expect(200);
    expect(rendered.body.body).toContain(`Ref ${t.reference}`);
    await api().delete(desk(`/canned-replies/${created.body.id}`)).set(bearer(admin.token)).expect(200);
    await api().post(desk(`/canned-replies/${created.body.id}/render`)).set(bearer(admin.token)).send({ ticketId: t.id }).expect(404);
  });

  it('editing a reply that doesn’t exist is 404', async () => {
    await api().patch(desk('/canned-replies/00000000-0000-4000-8000-000000000000')).set(bearer(admin.token)).send({ title: 'x' }).expect(404);
  });

  it('patients can’t use any of this', async () => {
    const p = await createPatient();
    await api().get(desk('/agents')).set(bearer(p.token)).expect(403);
    await api().post(desk('/tickets/bulk')).set(bearer(p.token)).send({ ticketIds: [p.id], action: 'close' }).expect(403);
  });
});
