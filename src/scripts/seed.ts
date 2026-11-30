/**
 * Development demo data: one verified hospital with an admin and an on-duty doctor, and one patient.
 * Refuses to run in production. Generated passwords and the staff authenticator secrets are written
 * to .seed-credentials.json (git-ignored) — never printed.
 */
import { writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { authenticator } from 'otplib';
import { env } from '../config/env.js';
import { prisma } from '../core/database/prisma.js';
import { hashPassword } from '../modules/auth/password.service.js';
import { encrypt } from '../core/security/crypto.js';

if (env.isProd) throw new Error('Refusing to seed a production database');

const password = `Sd!${randomBytes(9).toString('base64url')}9a`;
const tag = randomBytes(3).toString('hex');

async function main() {
  const passwordHash = await hashPassword(password);
  const hospital = await prisma.hospital.create({
    data: {
      name: 'Lagos Demo Hospital', registrationNumber: `DEMO-${tag}`, email: `hospital.${tag}@demo.smartdoc.ng`, state: 'Lagos', city: 'Ikeja',
      specialties: ['General Practice', 'Paediatrics'], emergencyServices: true, consultationFeeKobo: 300000, verificationStatus: 'VERIFIED', verifiedAt: new Date(),
    },
  });
  const adminSecret = authenticator.generateSecret(20);
  const doctorSecret = authenticator.generateSecret(20);
  const base = { status: 'ACTIVE' as const, emailVerifiedAt: new Date(), passwordHash };

  const admin = await prisma.user.create({
    data: { ...base, email: `admin.${tag}@demo.smartdoc.ng`, role: 'HOSPITAL', firstName: 'Bola', lastName: 'Adeyemi', mfaSecretEnc: encrypt(adminSecret), mfaEnabledAt: new Date(), memberships: { create: { hospitalId: hospital.id, role: 'ADMIN' } } },
  });
  const doctor = await prisma.user.create({
    data: {
      ...base, email: `doctor.${tag}@demo.smartdoc.ng`, role: 'DOCTOR', firstName: 'Musa', lastName: 'Bello', mfaSecretEnc: encrypt(doctorSecret), mfaEnabledAt: new Date(),
      memberships: { create: { hospitalId: hospital.id, role: 'DOCTOR' } },
      doctorProfile: { create: { mdcnLicenseNumber: `MDCN/DEMO/${tag}`, specialty: 'General Practice', languages: ['en', 'pcm', 'yo'], verificationStatus: 'VERIFIED', verifiedAt: new Date(), onDuty: true, onDutySince: new Date() } },
    },
  });
  const patient = await prisma.user.create({
    data: {
      ...base, email: `patient.${tag}@demo.smartdoc.ng`, role: 'PATIENT', firstName: 'Chioma', lastName: 'Okafor', preferredLanguage: 'en',
      patientProfile: { create: { dataProcessingConsentAt: new Date(), dateOfBirth: new Date('1994-05-12'), sex: 'FEMALE', genotype: 'AS', bloodGroup: 'O+', state: 'Lagos', allergies: { create: [{ substance: 'Penicillin', reaction: 'rash' }] } } },
    },
  });

  // One super admin per database; a platform admin the super admin "promoted" so both consoles can be tried.
  const superSecret = authenticator.generateSecret(20);
  const platformSecret = authenticator.generateSecret(20);
  const existingSuper = await prisma.user.findFirst({ where: { role: 'SUPER_ADMIN', status: 'ACTIVE' } });
  const superAdmin =
    existingSuper ??
    (await prisma.user.create({ data: { ...base, email: `super.${tag}@demo.smartdoc.ng`, role: 'SUPER_ADMIN', firstName: 'Ngozi', lastName: 'Eze', mfaSecretEnc: encrypt(superSecret), mfaEnabledAt: new Date() } }));
  const platformAdmin = await prisma.user.create({
    data: { ...base, email: `platform.${tag}@demo.smartdoc.ng`, role: 'ADMIN', roleBeforeAdmin: 'PATIENT', firstName: 'Tunde', lastName: 'Bakare', mfaSecretEnc: encrypt(platformSecret), mfaEnabledAt: new Date() },
  });

  writeFileSync(
    '.seed-credentials.json',
    JSON.stringify(
      {
        password,
        hospital: hospital.name,
        patient: patient.email,
        doctor: { email: doctor.email, totpSecret: doctorSecret },
        hospitalAdmin: { email: admin.email, totpSecret: adminSecret },
        superAdmin: existingSuper ? { email: superAdmin.email, note: 'already existed — use its original credentials' } : { email: superAdmin.email, totpSecret: superSecret },
        platformAdmin: { email: platformAdmin.email, totpSecret: platformSecret },
      },
      null,
      2,
    ),
  );
  console.log('Seeded demo hospital, hospital admin, doctor, patient, super admin and platform admin. Logins are in .seed-credentials.json');
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
