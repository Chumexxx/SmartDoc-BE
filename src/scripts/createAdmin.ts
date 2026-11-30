/**
 * The ONLY way to create a platform administrator. Run on the server by someone with database access:
 *
 *   npm run admin:create -- --email ops@smartdoc.ng --first Ada --last Obi
 *
 * The password is read from the SMARTDOC_ADMIN_PASSWORD environment variable (so it never lands in
 * shell history). The admin must set up an authenticator app on first sign-in before any admin
 * endpoint will respond.
 */
import { parseArgs } from 'node:util';
import { prisma } from '../lib/prisma.js';
import { hashPassword, passwordSchema } from '../auth/password.js';

const { values } = parseArgs({ options: { email: { type: 'string' }, first: { type: 'string' }, last: { type: 'string' } } });
const password = process.env.SMARTDOC_ADMIN_PASSWORD ?? '';

async function main() {
  if (!values.email || !values.first || !values.last) throw new Error('Usage: npm run admin:create -- --email <email> --first <name> --last <name>');
  const pw = passwordSchema.safeParse(password);
  if (!pw.success) throw new Error(`SMARTDOC_ADMIN_PASSWORD: ${pw.error.issues.map((i) => i.message).join(', ')}`);
  const email = values.email.toLowerCase().trim();
  if (await prisma.user.findUnique({ where: { email } })) throw new Error('A user with that email already exists');
  const user = await prisma.user.create({
    data: { email, firstName: values.first, lastName: values.last, role: 'PLATFORM_ADMIN', status: 'ACTIVE', emailVerifiedAt: new Date(), passwordHash: await hashPassword(pw.data) },
  });
  await prisma.auditLog.create({ data: { action: 'admin.create.cli', resourceType: 'user', resourceId: user.id, metadata: { email } } });
  console.log(`Created platform admin ${email}. They must enable two-factor authentication on first sign-in.`);
}

main()
  .catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
