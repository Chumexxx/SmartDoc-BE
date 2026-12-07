/**
 * The realtime channel (Socket.IO), with a real server and real clients: who may connect, who may join a
 * consultation's room, and who receives what.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { io as connect, type Socket } from 'socket.io-client';
import { app, api, bearer, createDoctor, createHospital, createPatient } from './helpers.js';
import { closeRealtime, emitToDoctorPool, emitToEncounter, emitToHospital, emitToUser, initRealtime } from '../src/realtime/socket.js';
import { env } from '../src/config/env.js';
import { signAccessToken } from '../src/services/token.service.js';

let server: HttpServer;
let url: string;
const sockets: Socket[] = [];

beforeAll(async () => {
  server = createServer(app);
  initRealtime(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  sockets.forEach((s) => s.disconnect());
  await closeRealtime();
  await new Promise((r) => server.close(r));
});

function open(token: string): Promise<Socket> {
  const s = connect(url, { path: '/realtime', auth: { token }, transports: ['websocket'], reconnection: false });
  sockets.push(s);
  return new Promise((resolve, reject) => {
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
}
const refused = (token: string) => open(token).then(() => 'connected', (e: Error) => e.message);
const next = <T>(s: Socket, event: string, ms = 3000) =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no ${event}`)), ms);
    s.once(event, (p: T) => (clearTimeout(t), resolve(p)));
  });
const nothing = (s: Socket, event: string, ms = 400) =>
  new Promise<boolean>((resolve) => {
    const t = setTimeout(() => (s.off(event, on), resolve(true)), ms);
    const on = () => (clearTimeout(t), resolve(false));
    s.once(event, on);
  });
const join = (s: Socket, encounterId: unknown) => s.timeout(3000).emitWithAck('encounter:join', { encounterId }) as Promise<{ ok: boolean }>;

describe('connecting', () => {
  it('needs a valid access token', async () => {
    expect(await refused('')).toBe('unauthorized');
    expect(await refused('not-a-jwt')).toBe('unauthorized');
  });

  it('refuses unknown or inactive accounts', async () => {
    expect(await refused(signAccessToken({ sub: randomUUID(), role: 'PATIENT', mfa: false, sid: randomUUID() }))).toBe('unauthorized');
  });

  it('when a role must use two-step verification, its sockets need it too', async () => {
    const hospital = await createHospital();
    const doctor = await createDoctor(hospital);
    const withoutMfa = signAccessToken({ sub: doctor.id, role: 'DOCTOR', mfa: false, sid: randomUUID() });
    const saved = env.MFA_REQUIRED_ROLES;
    try {
      env.MFA_REQUIRED_ROLES = ['DOCTOR'];
      expect(await refused(withoutMfa)).toBe('mfa_required');
      expect(await refused(doctor.token)).toBe('connected');
      env.MFA_REQUIRED_ROLES = [];
      expect(await refused(withoutMfa)).toBe('connected');
    } finally {
      env.MFA_REQUIRED_ROLES = saved;
    }
  });
});

describe('rooms and delivery', () => {
  it('a patient joins their own consultation, but not someone else’s or a malformed one', async () => {
    const ada = await createPatient();
    const kemi = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(ada.token)).send({}).expect(201);
    const adaSocket = await open(ada.token);
    const kemiSocket = await open(kemi.token);
    expect(await join(adaSocket, enc.body.id)).toEqual({ ok: true });
    expect(await join(kemiSocket, enc.body.id)).toEqual({ ok: false });
    expect(await join(kemiSocket, 'not-a-uuid')).toEqual({ ok: false });
    expect(await join(kemiSocket, randomUUID())).toEqual({ ok: false });

    const got = next(adaSocket, 'message:new');
    const leak = nothing(kemiSocket, 'message:new');
    emitToEncounter(enc.body.id, 'message:new', { id: 'm-1' });
    expect(await got).toEqual({ id: 'm-1' });
    expect(await leak).toBe(true);
  });

  it('typing is relayed to the others in the room, never to the sender or outsiders', async () => {
    const ada = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(ada.token)).send({}).expect(201);
    const phone = await open(ada.token);
    const laptop = await open(ada.token);
    await join(phone, enc.body.id);
    await join(laptop, enc.body.id);
    const seen = next<{ encounterId: string; userId: string; typing: boolean }>(laptop, 'typing');
    const echo = nothing(phone, 'typing');
    phone.emit('typing', { encounterId: enc.body.id, typing: true });
    expect(await seen).toEqual({ encounterId: enc.body.id, userId: ada.id, typing: true });
    expect(await echo).toBe(true);

    // A socket that hasn't joined can't type into the room.
    const outsider = await open((await createPatient()).token);
    const quiet = nothing(laptop, 'typing');
    outsider.emit('typing', { encounterId: enc.body.id, typing: true });
    outsider.emit('typing', { encounterId: 'bad', typing: 'yes' });
    expect(await quiet).toBe(true);
  });

  it('after leaving, consultation events stop arriving', async () => {
    const ada = await createPatient();
    const enc = await api().post('/api/v1/encounters').set(bearer(ada.token)).send({}).expect(201);
    const s = await open(ada.token);
    await join(s, enc.body.id);
    s.emit('encounter:leave', { encounterId: enc.body.id });
    s.emit('encounter:leave', { encounterId: 'bad' });
    await new Promise((r) => setTimeout(r, 150));
    const silent = nothing(s, 'encounter:updated');
    emitToEncounter(enc.body.id, 'encounter:updated', {});
    expect(await silent).toBe(true);
  });

  it('personal events reach only that person', async () => {
    const ada = await createPatient();
    const kemi = await createPatient();
    const a = await open(ada.token);
    const k = await open(kemi.token);
    const got = next(a, 'notification:new');
    const leak = nothing(k, 'notification:new');
    emitToUser(ada.id, 'notification:new', { title: 'Hi' });
    expect(await got).toEqual({ title: 'Hi' });
    expect(await leak).toBe(true);
  });

  it('queue updates go to verified doctors only; hospital events to that hospital’s staff', async () => {
    const hospital = await createHospital();
    const verified = await createDoctor(hospital);
    const pending = await createDoctor(hospital, { verified: false });
    const patient = await createPatient();
    const v = await open(verified.token);
    const p = await open(pending.token);
    const pt = await open(patient.token);
    const admin = await open(hospital.adminToken);

    const toVerified = next(v, 'queue:updated');
    const toPending = nothing(p, 'queue:updated');
    const toPatient = nothing(pt, 'queue:updated');
    emitToDoctorPool('queue:updated', {});
    expect(await toVerified).toEqual({});
    expect(await toPending).toBe(true);
    expect(await toPatient).toBe(true);

    const toAdmin = next(admin, 'encounter:updated');
    const toDoctor = next(v, 'encounter:updated');
    const notPatient = nothing(pt, 'encounter:updated');
    emitToHospital(hospital.hospitalId, 'encounter:updated', { hospital: true });
    expect(await toAdmin).toEqual({ hospital: true });
    expect(await toDoctor).toEqual({ hospital: true });
    expect(await notPatient).toBe(true);
  });
});
