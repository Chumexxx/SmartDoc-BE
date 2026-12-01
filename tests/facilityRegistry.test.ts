import { describe, expect, it } from 'vitest';
import { authenticator } from 'otplib';
import { api, bearer, createHospital, createPlatformAdmin, createRegistryFacility, PASSWORD, uniqueEmail } from './helpers.js';
import { sentEmails } from '../src/integrations/email.js';
import { prisma } from '../src/database/prisma.js';
import { parseRegistryFile } from '../src/services/facility-registry.service.js';

const nextCode = (secret: string) => authenticator.clone({ epoch: Date.now() + 30_000 }).generate(secret);

const register = (facilityCode: string, adminEmail = uniqueEmail('hadmin')) =>
  api()
    .post('/api/v1/auth/register/hospital')
    .send({ hospital: { facilityCode, email: uniqueEmail('hosp') }, admin: { email: adminEmail, password: PASSWORD, firstName: 'Bola', lastName: 'Ade' }, acceptTerms: true });

describe('hospitals register as a facility in the national registry', () => {
  it('a hospital that is not in the registry cannot register', async () => {
    const res = await register('NOT/A/REAL/CODE').expect(400);
    expect(res.body.error.message).toMatch(/registry/);
  });

  it('name, state and LGA come from the registry, not from what was typed', async () => {
    const facility = await createRegistryFacility();
    const adminEmail = uniqueEmail('hadmin');
    await register(facility.facilityCode, adminEmail).expect(201);
    const h = await prisma.hospital.findFirstOrThrow({ where: { registryEntryId: facility.id } });
    expect(h.name).toBe(facility.name);
    expect(h.state).toBe('Lagos');
    expect(h.city).toBe('Ikeja');
    expect(h.registrationNumber).toBe(facility.facilityCode);
    expect(h.verificationStatus).toBe('PENDING');
  });

  it('a facility can have only one SmartDoc account', async () => {
    const facility = await createRegistryFacility();
    await register(facility.facilityCode).expect(201);
    const second = await register(facility.facilityCode).expect(409);
    expect(second.body.error.message).toMatch(/already has a SmartDoc account/);
  });

  it('facilities the registry lists as closed cannot register', async () => {
    const facility = await createRegistryFacility({ operationalStatus: 'Closed' });
    await register(facility.facilityCode).expect(400);
  });

  it("the facility's officially registered email is told when someone registers it", async () => {
    const official = uniqueEmail('official');
    const facility = await createRegistryFacility({ email: official });
    await register(facility.facilityCode).expect(201);
    const notice = [...sentEmails].reverse().find((m) => m.to === official);
    expect(notice?.subject).toContain(facility.name);
    expect(notice?.text).toContain(facility.facilityCode);
  });

  it('search finds facilities by name or code and says whether they are still available', async () => {
    const facility = await createRegistryFacility();
    const byName = await api().get('/api/v1/facilities').query({ q: facility.name }).expect(200);
    expect(byName.body).toEqual([expect.objectContaining({ facilityCode: facility.facilityCode, available: true })]);
    await register(facility.facilityCode).expect(201);
    const byCode = await api().get('/api/v1/facilities').query({ q: facility.facilityCode }).expect(200);
    expect(byCode.body[0]).toMatchObject({ facilityCode: facility.facilityCode, available: false });
  });

  it('closing a hospital releases its facility so the real facility can register again', async () => {
    const h = await createHospital();
    const before = await prisma.hospital.findUniqueOrThrow({ where: { id: h.hospitalId } });
    const code = before.registrationNumber;
    await api()
      .post(`/api/v1/hospitals/${h.hospitalId}/close`)
      .set(bearer(h.adminToken))
      .send({ confirmName: before.name, password: PASSWORD, code: nextCode(h.adminSecret) })
      .expect(200);
    const after = await prisma.hospital.findUniqueOrThrow({ where: { id: h.hospitalId } });
    expect(after.registryEntryId).toBeNull();
    await register(code).expect(201);
  });
});

describe('admins keep the registry up to date', () => {
  it('imports an HFR export (column names vary), skipping unusable rows', () => {
    const csv = Buffer.from(
      'Facility Code,Facility Name,State,LGA,Ownership,Facility Level,Operational Status,Email\n' +
        '24/01/1/1/1/0001,Ikeja General,Lagos,Ikeja,Public,Secondary,Operational,ikejagh@example.ng\n' +
        ',No Code Clinic,Lagos,Ikeja,Private,Primary,Operational,\n' +
        '24/01/1/1/1/0001,Duplicate,Lagos,Ikeja,Public,Secondary,Operational,\n',
    );
    const { rows, skipped } = parseRegistryFile(csv, 'text/csv');
    expect(rows).toEqual([expect.objectContaining({ facilityCode: '24/01/1/1/1/0001', name: 'Ikeja General', state: 'Lagos', lga: 'Ikeja', email: 'ikejagh@example.ng' })]);
    expect(skipped.map((s) => s.row)).toEqual([3, 4]);
  });

  it('only admins can import, and the admin verification list shows the registry record', async () => {
    const h = await createHospital(false);
    // A code unique to this run, so re-running the suite against the same database still adds a new facility.
    const csv = Buffer.from(`code,name,state\nIMPORT/${Date.now()},Somewhere,Kano\n`);
    await api().post('/api/v1/admin/facility-registry/import').set(bearer(h.adminToken)).attach('file', csv, { filename: 'hfr.csv', contentType: 'text/csv' }).expect(403);

    const admin = await createPlatformAdmin();
    const imported = await api().post('/api/v1/admin/facility-registry/import').set(bearer(admin.token)).attach('file', csv, { filename: 'hfr.csv', contentType: 'text/csv' }).expect(200);
    expect(imported.body).toMatchObject({ created: 1, updated: 0, skippedCount: 0 });

    // The verification queue is oldest first, and a reused test database can hold many pending hospitals: page through.
    let mine: { registrationNumber: string; registry: unknown } | undefined;
    for (let page = 1; !mine; page++) {
      const pending = await api().get('/api/v1/admin/hospitals').query({ status: 'PENDING', pageSize: 100, page }).set(bearer(admin.token)).expect(200);
      mine = pending.body.find((x: { id: string }) => x.id === h.hospitalId);
      if (pending.body.length < 100) break;
    }
    expect(mine).toBeDefined();
    if (!mine) return;
    expect(mine.registry).toMatchObject({ facilityCode: mine.registrationNumber, state: 'Lagos', ownership: 'Private', facilityLevel: 'Secondary' });
    const stats = await api().get('/api/v1/admin/facility-registry').set(bearer(admin.token)).expect(200);
    expect(stats.body.total).toBeGreaterThan(0);
  });
});
