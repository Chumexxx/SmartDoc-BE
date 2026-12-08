/**
 * Development demo data you can sign in with and click through:
 *  - three hospitals (two verified, one awaiting review), each run by its own administrator account;
 *  - doctors, including one who works with two hospitals, one awaiting a licence check and one who left;
 *  - patients with medical history, consent, consultations at every stage, a prescription, payments and appointments;
 *  - support requests in different states, the starter help-centre articles and saved replies;
 *  - a super admin and a platform admin.
 *
 * Safe to re-run: the first run creates everything; later runs keep the data and only issue a new demo password.
 * Every demo account shares one generated password (or SEED_PASSWORD, which CI's end-to-end tests set), and two-step verification is off so you can try turning it
 * on. Logins are written to DEMO_ACCOUNTS.md (git-ignored) — never printed. Refuses to run in production.
 */
import { writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { Prisma, User } from '@prisma/client';
import { env } from '../config/env.js';
import { prisma } from '../database/prisma.js';
import { encrypt } from '../security/crypto.js';
import { hashPassword } from '../services/password.service.js';
import { seedHelpContent } from '../database/seeds/help.seed.js';
import { supportService } from '../services/support.service.js';
import { supportDeskService } from '../services/support-desk.service.js';

if (env.isProd) throw new Error('Refusing to seed a production database');

const DOMAIN = 'demo.smartdoc.ng';
const email = (local: string) => `${local}@${DOMAIN}`;
const OUT = 'DEMO_ACCOUNTS.md';
// CI's end-to-end run passes its own throwaway password (SEED_PASSWORD) so its browser tests can sign in.
const password = process.env.SEED_PASSWORD || `Demo-${randomBytes(6).toString('base64url')}-9a`;
const hours = (h: number) => new Date(Date.now() + h * 3600_000);
const days = (d: number) => hours(d * 24);

interface Account { who: string; role: string; email: string; notes: string }
const accounts: Account[] = [];

async function main() {
  const passwordHash = await hashPassword(password);
  const fresh = !(await prisma.user.findUnique({ where: { email: email('patient.chioma') } }));
  if (fresh) await createDemoData(passwordHash);
  await ensureDemoRegistry();

  // Every run: one new shared password for all demo accounts, two-step off, signed out everywhere.
  const demo = await prisma.user.findMany({ where: { email: { endsWith: `@${DOMAIN}` }, status: { not: 'DEACTIVATED' } }, select: { id: true } });
  const ids = demo.map((u) => u.id);
  await prisma.user.updateMany({ where: { id: { in: ids } }, data: { passwordHash, mfaSecretEnc: null, mfaEnabledAt: null, failedLoginCount: 0, lockedUntil: null } });
  await prisma.refreshToken.updateMany({ where: { userId: { in: ids }, revokedAt: null }, data: { revokedAt: new Date() } });
  await prisma.mfaRecoveryCode.deleteMany({ where: { userId: { in: ids } } });

  // The super admin: there is only ever one. Reuse a demo one from an older seed if present.
  const superAdmin = await prisma.user.findFirst({ where: { role: 'SUPER_ADMIN', status: 'ACTIVE' } });
  if (!fresh) await describeExisting(superAdmin);

  writeFileSync(OUT, render(superAdmin));
  await seedHelpContent((superAdmin ?? (await prisma.user.findFirstOrThrow({ where: { email: email('admin.tunde') } }))).id);
  console.log(`${fresh ? 'Created' : 'Refreshed'} the SmartDoc demo data. Sign-in details are in ${OUT} (git-ignored).`);
}

// ─── Demo facility registry ────────────────────────────────────────────────

/**
 * Hospitals register as a facility in the national Health Facility Registry. Production imports the real export
 * (npm run registry:import); for local use the seed adds the demo hospitals' facilities plus a few unclaimed demo
 * facilities you can register as. Every run makes sure they exist and links the demo hospitals to theirs.
 */
const DEMO_FACILITIES = [
  { facilityCode: 'LSMOH/DEMO/001', name: 'Lagos Demo Hospital', state: 'Lagos', lga: 'Ikeja', ownership: 'Private', facilityLevel: 'Secondary' },
  { facilityCode: 'FCT/DEMO/014', name: 'Abuja Demo Clinic', state: 'FCT', lga: 'Abuja Municipal', ownership: 'Private', facilityLevel: 'Primary' },
  { facilityCode: 'KNSMOH/DEMO/203', name: 'Kano Demo Specialist Hospital', state: 'Kano', lga: 'Nassarawa', ownership: 'Public', facilityLevel: 'Tertiary' },
  { facilityCode: 'OYSMOH/DEMO/310', name: 'Ibadan Demo Teaching Hospital', state: 'Oyo', lga: 'Ibadan North', ownership: 'Public', facilityLevel: 'Tertiary' },
  { facilityCode: 'RVSMOH/DEMO/122', name: 'Port Harcourt Demo Medical Centre', state: 'Rivers', lga: 'Port Harcourt', ownership: 'Private', facilityLevel: 'Secondary' },
  { facilityCode: 'ENSMOH/DEMO/045', name: 'Enugu Demo Family Clinic', state: 'Enugu', lga: 'Enugu East', ownership: 'Private', facilityLevel: 'Primary' },
  { facilityCode: 'KDSMOH/DEMO/077', name: 'Kaduna Demo General Hospital', state: 'Kaduna', lga: 'Kaduna North', ownership: 'Public', facilityLevel: 'Secondary' },
  { facilityCode: 'LSMOH/DEMO/999', name: 'Surulere Demo Clinic (closed)', state: 'Lagos', lga: 'Surulere', ownership: 'Private', facilityLevel: 'Primary', operationalStatus: 'Closed' },
];

async function ensureDemoRegistry() {
  for (const f of DEMO_FACILITIES) {
    const entry = await prisma.facilityRegistryEntry.upsert({
      where: { facilityCode: f.facilityCode },
      create: { operationalStatus: 'Operational', source: 'DEMO', ...f, email: email(`registry.${f.facilityCode.split('/').pop()}`) },
      update: {},
    });
    await prisma.hospital.updateMany({ where: { registrationNumber: f.facilityCode, registryEntryId: null, closedAt: null }, data: { registryEntryId: entry.id } });
  }
}

// ─── Building the dataset ──────────────────────────────────────────────────

async function createDemoData(passwordHash: string) {
  const base = { status: 'ACTIVE' as const, emailVerifiedAt: new Date(), passwordHash };

  // Hospitals
  const lagos = await prisma.hospital.create({
    data: { name: 'Lagos Demo Hospital', registrationNumber: 'LSMOH/DEMO/001', email: email('lagos-hospital'), phone: '+2348010000001', address: '12 Allen Avenue', city: 'Ikeja', state: 'Lagos', specialties: ['General Practice', 'Paediatrics', 'Obstetrics'], emergencyServices: true, bedCapacity: 120, consultationFeeKobo: 300000, verificationStatus: 'VERIFIED', verifiedAt: days(-60) },
  });
  const abuja = await prisma.hospital.create({
    data: { name: 'Abuja Demo Clinic', registrationNumber: 'FCT/DEMO/014', email: email('abuja-clinic'), phone: '+2348010000002', address: '4 Aminu Kano Crescent', city: 'Wuse II', state: 'FCT', specialties: ['General Practice', 'Internal Medicine'], emergencyServices: false, bedCapacity: 40, consultationFeeKobo: 500000, verificationStatus: 'VERIFIED', verifiedAt: days(-30) },
  });
  const kano = await prisma.hospital.create({
    data: { name: 'Kano Demo Specialist Hospital', registrationNumber: 'KNSMOH/DEMO/203', email: email('kano-hospital'), city: 'Nassarawa', state: 'Kano', specialties: ['Paediatrics'], emergencyServices: true, verificationStatus: 'PENDING' },
  });

  // Hospital administrators (each with their own login, so the audit trail shows who did what)
  const lagosAdmin = await user(base, 'admin.bola', 'HOSPITAL', 'Bola', 'Adeyemi', { memberships: { create: { hospitalId: lagos.id, role: 'ADMIN', joinedAt: days(-60) } } });
  await user(base, 'admin.kunle', 'HOSPITAL', 'Kunle', 'Ojo', { memberships: { create: { hospitalId: lagos.id, role: 'ADMIN', joinedAt: days(-20) } } });
  const abujaAdmin = await user(base, 'admin.hauwa', 'HOSPITAL', 'Hauwa', 'Musa', { memberships: { create: { hospitalId: abuja.id, role: 'ADMIN', joinedAt: days(-30) } } });
  await user(base, 'admin.sani', 'HOSPITAL', 'Sani', 'Abdullahi', { memberships: { create: { hospitalId: kano.id, role: 'ADMIN' } } });
  accounts.push(
    { who: 'Bola Adeyemi', role: 'Hospital administrator', email: email('admin.bola'), notes: 'Lagos Demo Hospital. Doctors tab: active, pending-licence and former doctors; invitations; close-hospital in settings.' },
    { who: 'Kunle Ojo', role: 'Hospital co-administrator', email: email('admin.kunle'), notes: 'Second administrator of Lagos Demo Hospital (so Bola can delete their account without closing the hospital).' },
    { who: 'Hauwa Musa', role: 'Hospital administrator', email: email('admin.hauwa'), notes: 'Abuja Demo Clinic — the only administrator, so deleting this account offers to close the clinic.' },
    { who: 'Sani Abdullahi', role: 'Hospital administrator', email: email('admin.sani'), notes: 'Kano Demo Specialist Hospital — still awaiting SmartDoc verification.' },
  );

  // Doctors
  const doctor = (local: string, first: string, last: string, mdcn: string, specialty: string, status: 'VERIFIED' | 'PENDING', onDuty: boolean, memberships: Prisma.HospitalMembershipCreateWithoutUserInput[]) =>
    user(base, local, 'DOCTOR', first, last, {
      memberships: { create: memberships },
      doctorProfile: { create: { mdcnLicenseNumber: mdcn, specialty, languages: ['en', 'pcm'], verificationStatus: status, verifiedAt: status === 'VERIFIED' ? days(-50) : null, onDuty, onDutySince: onDuty ? hours(-2) : null } },
    });
  const musa = await doctor('dr.musa', 'Musa', 'Bello', 'MDCN/DEMO/1001', 'General Practice', 'VERIFIED', true, [
    { hospital: { connect: { id: lagos.id } }, role: 'DOCTOR', joinedAt: days(-55) },
    { hospital: { connect: { id: abuja.id } }, role: 'DOCTOR', joinedAt: days(-25) },
  ]);
  const aisha = await doctor('dr.aisha', 'Aisha', 'Lawal', 'MDCN/DEMO/1002', 'Internal Medicine', 'VERIFIED', true, [{ hospital: { connect: { id: abuja.id } }, role: 'DOCTOR', joinedAt: days(-28) }]);
  await doctor('dr.emeka', 'Emeka', 'Nwosu', 'MDCN/DEMO/1003', 'Paediatrics', 'PENDING', false, [{ hospital: { connect: { id: lagos.id } }, role: 'DOCTOR', joinedAt: days(-2) }]);
  await doctor('dr.femi', 'Femi', 'Adebayo', 'MDCN/DEMO/1004', 'General Practice', 'VERIFIED', false, [
    { hospital: { connect: { id: lagos.id } }, role: 'DOCTOR', active: false, joinedAt: days(-90), endedAt: days(-10), endedBy: 'DOCTOR', endReason: 'Relocating to Ibadan' },
  ]);
  accounts.push(
    { who: 'Dr Musa Bello', role: 'Doctor', email: email('dr.musa'), notes: 'Works with Lagos AND Abuja (one account). On duty: sees the queue, an active case, past patients, a prescription, appointments. Profile → My hospitals to leave one.' },
    { who: 'Dr Aisha Lawal', role: 'Doctor', email: email('dr.aisha'), notes: 'Abuja Demo Clinic only. On duty.' },
    { who: 'Dr Emeka Nwosu', role: 'Doctor', email: email('dr.emeka'), notes: 'Lagos — licence awaiting the hospital’s check, so he can’t take cases yet.' },
    { who: 'Dr Femi Adebayo', role: 'Doctor', email: email('dr.femi'), notes: 'Left Lagos Demo Hospital and has no hospital now: signs in but has no patient access until a hospital invites him.' },
  );

  // Patients
  const chioma = await user(base, 'patient.chioma', 'PATIENT', 'Chioma', 'Okafor', {
    phone: '+2348030000001',
    patientProfile: {
      create: {
        dataProcessingConsentAt: days(-40), dateOfBirth: new Date('1994-05-12'), sex: 'FEMALE', genotype: 'AS', bloodGroup: 'O+', heightCm: 165, weightKg: 62.5, state: 'Lagos', lga: 'Ikeja',
        addressEnc: encrypt('7 Opebi Road, Ikeja'), emergencyContactName: 'Ifeanyi Okafor', emergencyContactPhoneEnc: encrypt('+2348030000009'), emergencyContactRelation: 'Brother',
        preferredHospitalId: lagos.id,
        allergies: { create: [{ substance: 'Penicillin', reaction: 'Rash' }] },
        medications: { create: [{ name: 'Folic acid', dose: '5 mg', frequency: 'daily' }] },
        conditions: { create: [{ name: 'Asthma (mild)', notes: 'Uses an inhaler when needed' }] },
      },
    },
  });
  const ibrahim = await user(base, 'patient.ibrahim', 'PATIENT', 'Ibrahim', 'Sani', { patientProfile: { create: { dataProcessingConsentAt: days(-5), dateOfBirth: new Date('1968-11-02'), sex: 'MALE', genotype: 'AA', state: 'FCT', conditions: { create: [{ name: 'Hypertension' }] } } } });
  const grace = await user(base, 'patient.grace', 'PATIENT', 'Grace', 'Etim', { preferredLanguage: 'pcm', patientProfile: { create: { dataProcessingConsentAt: days(-1), dateOfBirth: new Date('2001-02-20'), sex: 'FEMALE', state: 'Lagos' } } });
  accounts.push(
    { who: 'Chioma Okafor', role: 'Patient', email: email('patient.chioma'), notes: 'Full history, consents to Lagos (full record) and Abuja (consultations only); a closed consultation with prescription, an active one with Dr Musa, an appointment, support requests.' },
    { who: 'Ibrahim Sani', role: 'Patient', email: email('patient.ibrahim'), notes: 'An emergency (red) case waiting in the doctors’ queue — sign in as Dr Musa or Dr Aisha to accept it.' },
    { who: 'Grace Etim', role: 'Patient', email: email('patient.grace'), notes: 'New patient who prefers Pidgin; a health check still with the AI assistant.' },
  );

  await prisma.consent.createMany({
    data: [
      { patientId: chioma.id, hospitalId: lagos.id, scope: 'FULL_RECORD', grantedAt: days(-40) },
      { patientId: chioma.id, hospitalId: abuja.id, scope: 'ENCOUNTERS_ONLY', grantedAt: days(-3) },
      { patientId: ibrahim.id, hospitalId: abuja.id, scope: 'FULL_RECORD', grantedAt: days(-5) },
    ],
  });

  // Consultations at every stage
  const closed = await encounter(chioma, {
    hospitalId: lagos.id, doctorId: musa.id, status: 'CLOSED', triageLevel: 'YELLOW', title: 'Sore throat and fever', chiefComplaint: 'Sore throat and fever for 3 days',
    createdAt: days(-12), closedAt: days(-12), closedReason: 'Treated',
  }, [
    ['AI', 'Hello Chioma, I’m SmartDoc’s health assistant. What’s bothering you today?'],
    ['PATIENT', 'I have had a sore throat and fever for three days. It hurts to swallow.'],
    ['AI', 'I’m sorry you feel unwell. Have you had any difficulty breathing, a rash, or a temperature above 39°C?'],
    ['PATIENT', 'No difficulty breathing. Temperature was 38.5 last night.'],
    ['DOCTOR', 'Hello Chioma, I’m Dr Bello. From your answers this looks like tonsillitis. I’ll prescribe an antibiotic that is safe with your penicillin allergy.'],
    ['PATIENT', 'Thank you doctor.'],
  ], musa);
  await prisma.triageAssessment.create({ data: { encounterId: closed.id, level: 'YELLOW', redFlags: [], rationale: 'Fever and sore throat without airway compromise', source: 'ai', createdAt: days(-12) } });
  await prisma.clinicalSummary.create({
    data: {
      encounterId: closed.id, approvedById: musa.id, approvedAt: days(-12), modelVersion: 'demo',
      contentEnc: encrypt(JSON.stringify({ presenting_complaint: 'Sore throat and fever, 3 days', history_of_presenting_complaint: 'Odynophagia, Tmax 38.5°C, no breathing difficulty', associated_symptoms: ['fever', 'painful swallowing'], relevant_history: ['Mild asthma'], medications_and_remedies_taken: ['Paracetamol'], allergies: ['Penicillin (rash)'], red_flags: [], gaps: [], suggested_questions: [] })),
    },
  });
  await prisma.prescription.create({
    data: { encounterId: closed.id, doctorId: musa.id, patientId: chioma.id, issuedAt: days(-12), notes: 'Penicillin allergy — macrolide chosen.', items: { create: [{ drugName: 'Azithromycin', strength: '500 mg', dose: '1 tablet', frequency: 'once daily', durationDays: 3, instructions: 'Take an hour before food' }, { drugName: 'Paracetamol', strength: '500 mg', dose: '2 tablets', frequency: 'every 6 hours as needed', durationDays: 5 }] } },
  });
  const closedPayment = await prisma.payment.create({ data: { userId: chioma.id, encounterId: closed.id, amountKobo: 300000, reference: 'DEMO-PAY-0001', status: 'SUCCESS', paidAt: days(-12), createdAt: days(-12) } });
  await prisma.payment.create({ data: { userId: chioma.id, encounterId: closed.id, amountKobo: 300000, reference: 'DEMO-PAY-0002', status: 'FAILED', createdAt: days(-12) } });

  const active = await encounter(chioma, { hospitalId: abuja.id, doctorId: musa.id, status: 'WITH_DOCTOR', triageLevel: 'ORANGE', title: 'Wheezing at night', chiefComplaint: 'Wheezing and chest tightness at night', createdAt: hours(-3) }, [
    ['AI', 'Hello Chioma, welcome back. What’s happening today?'],
    ['PATIENT', 'My asthma is worse. I wake up at night wheezing and my chest feels tight.'],
    ['AI', 'Thank you. Because your symptoms wake you at night, I’d like a doctor to see you soon. Connecting you now.'],
    ['DOCTOR', 'Hi Chioma, Dr Bello here again. How many times a day are you using your inhaler?'],
  ], musa);
  await prisma.triageAssessment.create({ data: { encounterId: active.id, level: 'ORANGE', redFlags: ['nocturnal wheeze'], rationale: 'Worsening asthma with night symptoms', source: 'ai' } });
  await prisma.payment.create({ data: { userId: chioma.id, encounterId: active.id, amountKobo: 500000, reference: 'DEMO-PAY-0003', status: 'SUCCESS', paidAt: hours(-3) } });

  const red = await encounter(ibrahim, { status: 'AWAITING_DOCTOR', triageLevel: 'RED', title: 'Chest pain', chiefComplaint: 'Crushing chest pain for 20 minutes', createdAt: hours(-0.1) }, [
    ['AI', 'Hello Ibrahim, I’m SmartDoc’s health assistant. What’s bothering you?'],
    ['PATIENT', 'I have crushing chest pain spreading to my left arm for 20 minutes.'],
    ['AI', 'This could be a heart emergency. Call 112 or go to the nearest emergency department now. I’m alerting an on-duty doctor at the same time.'],
  ]);
  await prisma.triageAssessment.create({ data: { encounterId: red.id, level: 'RED', redFlags: ['chest pain radiating to arm'], rationale: 'Possible acute coronary syndrome', source: 'rules' } });
  await prisma.handoff.create({ data: { encounterId: red.id, triageLevel: 'RED', status: 'PENDING', slaDeadline: hours(2), reason: 'Emergency: chest pain' } });
  await prisma.payment.create({ data: { userId: ibrahim.id, encounterId: red.id, amountKobo: 0, reference: `waived_${red.id}`, status: 'WAIVED' } });

  await encounter(grace, { status: 'AI_INTAKE', triageLevel: 'GREEN', language: 'pcm', title: 'Belle dey pain me', chiefComplaint: 'Mild stomach ache since morning', createdAt: hours(-1) }, [
    ['AI', 'Hello Grace, I be SmartDoc health assistant. Wetin dey worry you today?'],
    ['PATIENT', 'Belle dey pain me small since morning.'],
  ]);

  // Appointments and availability
  const slots = [1, 2, 3].flatMap((d) => [9, 10, 11].map((h) => ({ doctorId: musa.id, startsAt: atHour(d, h), endsAt: atHour(d, h, 30) })));
  await prisma.availabilitySlot.createMany({ data: slots });
  await prisma.appointment.create({ data: { patientId: chioma.id, doctorId: musa.id, hospitalId: abuja.id, encounterId: active.id, startsAt: atHour(2, 10), endsAt: atHour(2, 10, 30), reason: 'Asthma review' } });
  await prisma.availabilitySlot.createMany({ data: [1, 2].map((d) => ({ doctorId: aisha.id, startsAt: atHour(d, 14), endsAt: atHour(d, 14, 30) })) });

  // SmartDoc staff
  const tunde = await user(base, 'admin.tunde', 'ADMIN', 'Tunde', 'Bakare', { roleBeforeAdmin: 'PATIENT' });
  accounts.push({ who: 'Tunde Bakare', role: 'Platform admin', email: email('admin.tunde'), notes: 'Admin console: overview, analytics, verification (Kano hospital, Dr Emeka), users, audit, support desk and help centre.' });
  if (!(await prisma.user.findFirst({ where: { role: 'SUPER_ADMIN', status: 'ACTIVE' } }))) await user(base, 'super.ngozi', 'SUPER_ADMIN', 'Ngozi', 'Eze', {});

  // Support requests in different states
  const open = async (requester: User | null, subject: string, category: Prisma.SupportTicketCreateInput['category'], message: string, extra: { paymentId?: string; encounterId?: string; contact?: { name: string; email: string } } = {}) =>
    (await supportService.createTicket({ requester, subject, category, message, source: requester ? 'APP' : 'CONTACT_FORM', ...extra })).ticket;
  const t1 = await open(chioma, 'I was charged twice for one consultation', 'PAYMENT', 'I paid for my sore-throat consultation and the money left my account twice. Please refund one.', { paymentId: closedPayment.id });
  await supportDeskService.postReply(t1, tunde.id, 'Hi Chioma, thanks for flagging this. Only one payment went through on our side; the second attempt failed and your bank should reverse the hold within 3–5 working days. Could you confirm whether it has cleared?', { status: 'WAITING_ON_USER' });
  await supportDeskService.applyUpdate(t1, { assignedToId: tunde.id });
  const t2 = await open(chioma, 'How do I share my record with another hospital?', 'PRIVACY', 'I want Abuja Demo Clinic to see my full record.');
  await supportDeskService.postReply(t2, tunde.id, 'Go to **Profile → Consent**, find the clinic and choose **Full record**. You can withdraw it at any time.', { status: 'RESOLVED' });
  await supportService.saveRating((await prisma.supportTicket.findUniqueOrThrow({ where: { id: t2.id } })), 5, 'Quick and clear, thank you');
  await open(musa, 'Video call keeps dropping', 'TECHNICAL', 'Calls with patients drop after about a minute on mobile data.');
  await open(lagosAdmin, 'Can I change our consultation fee for children?', 'HOSPITAL', 'We want a lower fee for patients under 12.');
  await open(abujaAdmin, 'Lost my phone with the authenticator app', 'SECURITY', 'I can’t get codes any more. Please help me get back in.');
  await open(null, 'Is SmartDoc available in Port Harcourt?', 'OTHER', 'I would like to know if hospitals in Rivers State use SmartDoc.', { contact: { name: 'Blessing Amadi', email: email('blessing.public') } });
}

async function user(base: { status: 'ACTIVE'; emailVerifiedAt: Date; passwordHash: string }, local: string, role: User['role'], firstName: string, lastName: string, extra: Partial<Prisma.UserCreateInput>) {
  return prisma.user.create({ data: { ...base, email: email(local), role, firstName, lastName, ...extra } });
}

async function encounter(patient: User, data: Partial<Prisma.EncounterUncheckedCreateInput>, messages: [('AI' | 'PATIENT' | 'DOCTOR'), string][], doctor?: User) {
  const start = (data.createdAt as Date | undefined) ?? new Date();
  const e = await prisma.encounter.create({ data: { patientId: patient.id, channel: 'WEB', ...data, createdAt: start, lastMessageAt: new Date(start.getTime() + messages.length * 60_000) } });
  await prisma.message.createMany({
    data: messages.map(([senderType, text], i) => ({
      encounterId: e.id, senderType, senderId: senderType === 'PATIENT' ? patient.id : senderType === 'DOCTOR' ? doctor?.id : null,
      bodyEnc: encrypt(text), createdAt: new Date(start.getTime() + (i + 1) * 60_000),
    })),
  });
  return e;
}

/** A time `d` days from now at h:m Lagos time (UTC+1). */
function atHour(d: number, h: number, m = 0) {
  const t = new Date(Date.now() + d * 86400_000);
  t.setUTCHours(h - 1, m, 0, 0);
  return t;
}

// ─── The sign-in sheet ─────────────────────────────────────────────────────

async function describeExisting(superAdmin: User | null) {
  const rows = await prisma.user.findMany({ where: { email: { endsWith: `@${DOMAIN}` }, status: 'ACTIVE', role: { not: 'SUPER_ADMIN' } }, orderBy: [{ role: 'asc' }, { email: 'asc' }] });
  for (const u of rows) accounts.push({ who: `${u.role === 'DOCTOR' ? 'Dr ' : ''}${u.firstName} ${u.lastName}`, role: u.role.toLowerCase().replace('_', ' '), email: u.email ?? '', notes: '' });
  void superAdmin;
}

function render(superAdmin: User | null) {
  const superRow = superAdmin
    ? superAdmin.email?.endsWith(`@${DOMAIN}`)
      ? `| ${superAdmin.firstName} ${superAdmin.lastName} | Super admin | ${superAdmin.email} | The one super admin: promotes admins; can't be deleted from the app. |`
      : `| ${superAdmin.firstName} ${superAdmin.lastName} | Super admin | ${superAdmin.email} | Not a demo account — sign in with its own password. |`
    : '';
  return `# SmartDoc demo accounts

Local development only. This file is git-ignored; \`npm run db:seed\` rewrites it with a **new password each run**.

**Password for every demo account:** \`${password}\`

Two-step verification is **off** on all demo accounts. Turn it on from Profile → Security to try it (you'll get recovery codes).
Web: http://localhost:5173 · API docs: http://localhost:4000/api/v1/docs

| Who | Role | Email | What to try |
| --- | --- | --- | --- |
${accounts.map((a) => `| ${a.who} | ${a.role} | ${a.email} | ${a.notes} |`).join('\n')}
${superRow}

Also try, signed out: the help centre (/help) and the contact form (/contact).

To register a new hospital, search for one of the unclaimed demo facilities, e.g. "Ibadan Demo Teaching Hospital", "Port Harcourt Demo Medical Centre", "Enugu Demo Family Clinic" or "Kaduna Demo General Hospital". "Surulere Demo Clinic (closed)" shows how a closed facility is refused. Real deployments import the national registry with \`npm run registry:import -- <hfr-export.csv>\`.
Emails (verification codes, invitations, support replies) are printed in the API console when SMTP isn't configured.
`;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
