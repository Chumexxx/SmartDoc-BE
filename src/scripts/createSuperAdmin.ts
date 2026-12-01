/**
 * Seeds the single SUPER ADMIN. This is the only way to create one — there is no API for it.
 * Run on the server by someone with database access:
 *
 *   SMARTDOC_SUPERADMIN_PASSWORD='…' npm run superadmin:create -- --email owner@smartdoc.ng --first Ada --last Obi
 *
 * The password comes from an environment variable so it never lands in shell history. The super admin
 * must set up an authenticator app on first sign-in. Only the super admin can then promote existing
 * users to platform admin; platform admins cannot create other admins or touch the super admin.
 */
import { parseArgs } from 'node:util';
import { prisma } from '../database/prisma.js';
import { hashPassword } from '../services/password.service.js';
import { passwordSchema } from '../dtos/common.dto.js';
import { audit } from '../services/audit.service.js';

const { values } = parseArgs({ options: { email: { type: 'string' }, first: { type: 'string' }, last: { type: 'string' } } });
const password = process.env.SMARTDOC_SUPERADMIN_PASSWORD ?? '';

async function main() {
  if (!values.email || !values.first || !values.last) throw new Error('Usage: npm run superadmin:create -- --email <email> --first <name> --last <name>');
  if (await prisma.user.findFirst({ where: { role: 'SUPER_ADMIN', status: { not: 'DEACTIVATED' } } })) {
    throw new Error('A super admin already exists. There can be only one.');
  }
  const pw = passwordSchema.safeParse(password);
  if (!pw.success) throw new Error(`SMARTDOC_SUPERADMIN_PASSWORD: ${pw.error.issues.map((i) => i.message).join(', ')}`);
  const email = values.email.toLowerCase().trim();
  if (await prisma.user.findUnique({ where: { email } })) throw new Error('A user with that email already exists');
  const user = await prisma.user.create({
    data: { email, firstName: values.first, lastName: values.last, role: 'SUPER_ADMIN', status: 'ACTIVE', emailVerifiedAt: new Date(), passwordHash: await hashPassword(pw.data) },
  });
  await audit(null, { action: 'superadmin.create.cli', resourceType: 'user', resourceId: user.id, metadata: { email } }, null);
  console.log(`Created super admin ${email}. Two-step verification is required on first sign-in.`);
}

main()
  .catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
