import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createPatient, createPlatformAdmin, login } from './helpers.js';
import { prisma } from '../src/core/database/prisma.js';
import { env } from '../src/config/env.js';

let superAdmin: { token: string; id: string };
let admin: { token: string; id: string };
const reason = { reason: 'Test of admin hierarchy' };

beforeAll(async () => {
  superAdmin = await createPlatformAdmin('SUPER_ADMIN');
  admin = await createPlatformAdmin('ADMIN');
});

describe('super admin and admin hierarchy', () => {
  it('the super admin promotes a verified user to admin, which signs them out (and enforces MFA where configured)', async () => {
    const p = await createPatient();
    await api().post(`/api/v1/admin/users/${p.id}/promote`).set(bearer(superAdmin.token)).send(reason).expect(200);
    const u = await prisma.user.findUniqueOrThrow({ where: { id: p.id } });
    expect(u.role).toBe('ADMIN');
    expect(u.roleBeforeAdmin).toBe('PATIENT');
    await api().post('/api/v1/auth/refresh').send({ refreshToken: p.refreshToken }).expect(401); // old session revoked
    const s = await login(p.email);
    await api().get('/api/v1/admin/stats').set(bearer(s.accessToken!)).expect(200); // MFA recommended, not forced, by default
    const before = env.MFA_REQUIRED_ROLES;
    env.MFA_REQUIRED_ROLES = ['ADMIN'];
    try {
      await api().get('/api/v1/admin/stats').set(bearer(s.accessToken!)).expect(403); // ...unless MFA_REQUIRED_ROLES lists ADMIN
    } finally {
      env.MFA_REQUIRED_ROLES = before;
    }
  });

  it('the super admin demotes an admin back to their previous role', async () => {
    const p = await createPatient();
    await api().post(`/api/v1/admin/users/${p.id}/promote`).set(bearer(superAdmin.token)).send(reason).expect(200);
    await api().post(`/api/v1/admin/users/${p.id}/demote`).set(bearer(superAdmin.token)).send(reason).expect(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: p.id } })).role).toBe('PATIENT');
  });

  it('a platform admin cannot create (promote) other admins', async () => {
    const p = await createPatient();
    await api().post(`/api/v1/admin/users/${p.id}/promote`).set(bearer(admin.token)).send(reason).expect(403);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: p.id } })).role).toBe('PATIENT');
  });

  it('a platform admin cannot suspend, reset or delete the super admin', async () => {
    await api().post(`/api/v1/admin/users/${superAdmin.id}/status`).set(bearer(admin.token)).send({ status: 'SUSPENDED', ...reason }).expect(403);
    await api().post(`/api/v1/admin/users/${superAdmin.id}/reset-mfa`).set(bearer(admin.token)).send(reason).expect(403);
    await api().post(`/api/v1/admin/users/${superAdmin.id}/delete`).set(bearer(admin.token)).send(reason).expect(403);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: superAdmin.id } })).status).toBe('ACTIVE');
  });

  it('a platform admin cannot act on a fellow admin; the super admin can', async () => {
    const other = await createPlatformAdmin('ADMIN');
    await api().post(`/api/v1/admin/users/${other.id}/status`).set(bearer(admin.token)).send({ status: 'SUSPENDED', ...reason }).expect(403);
    await api().post(`/api/v1/admin/users/${other.id}/delete`).set(bearer(admin.token)).send(reason).expect(403);
    await api().post(`/api/v1/admin/users/${other.id}/status`).set(bearer(superAdmin.token)).send({ status: 'SUSPENDED', ...reason }).expect(200);
  });

  it('nobody — not even the super admin — can delete the super admin through the API', async () => {
    await api().post(`/api/v1/admin/users/${superAdmin.id}/delete`).set(bearer(superAdmin.token)).send(reason).expect(400);
  });

  it('a platform admin can still manage ordinary users', async () => {
    const p = await createPatient();
    await api().post(`/api/v1/admin/users/${p.id}/status`).set(bearer(admin.token)).send({ status: 'SUSPENDED', ...reason }).expect(200);
    await api().post(`/api/v1/admin/users/${p.id}/delete`).set(bearer(admin.token)).send(reason).expect(200);
    const u = await prisma.user.findUniqueOrThrow({ where: { id: p.id } });
    expect(u.status).toBe('DEACTIVATED');
    expect(u.email).toMatch(/^deleted\+/);
  });

  it('every admin action is written to the audit log with its reason', async () => {
    const rows = await prisma.auditLog.findMany({ where: { actorId: superAdmin.id, action: { in: ['admin.user.promote', 'admin.user.demote'] } } });
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect((rows[0]!.metadata as { reason: string }).reason).toBe(reason.reason);
  });
});
