-- Five roles instead of six: PATIENT, DOCTOR, HOSPITAL, ADMIN, SUPER_ADMIN.
--   HOSPITAL_ADMIN + HOSPITAL_STAFF -> HOSPITAL (manager vs staff stays on HospitalMembership.role)
--   PLATFORM_ADMIN                  -> ADMIN

-- 1. Audit log keeps the role text as it was written, so old entries and their hash chain are untouched.
--    (ALTER TABLE does not fire the append-only row trigger.)
ALTER TABLE "AuditLog" ALTER COLUMN "actorRole" TYPE TEXT USING "actorRole"::text;

-- 2. Swap the enum and remap existing users.
CREATE TYPE "Role_new" AS ENUM ('PATIENT', 'DOCTOR', 'HOSPITAL', 'ADMIN', 'SUPER_ADMIN');

ALTER TABLE "User" ALTER COLUMN "role" TYPE "Role_new" USING (
  CASE "role"::text WHEN 'HOSPITAL_ADMIN' THEN 'HOSPITAL' WHEN 'HOSPITAL_STAFF' THEN 'HOSPITAL' WHEN 'PLATFORM_ADMIN' THEN 'ADMIN' ELSE "role"::text END
)::"Role_new";

ALTER TABLE "User" ALTER COLUMN "roleBeforeAdmin" TYPE "Role_new" USING (
  CASE "roleBeforeAdmin"::text WHEN 'HOSPITAL_ADMIN' THEN 'HOSPITAL' WHEN 'HOSPITAL_STAFF' THEN 'HOSPITAL' WHEN 'PLATFORM_ADMIN' THEN 'ADMIN' ELSE "roleBeforeAdmin"::text END
)::"Role_new";

DROP TYPE "Role";
ALTER TYPE "Role_new" RENAME TO "Role";
