-- Hospitals no longer have a separate "staff" role: the people who run the hospital account are its administrators,
-- and its clinicians are its doctors. Existing STAFF memberships are ended (not promoted, which would widen access);
-- pending STAFF invitations are cancelled.

CREATE TYPE "MembershipEndedBy" AS ENUM ('HOSPITAL', 'DOCTOR', 'ADMIN');

ALTER TABLE "HospitalMembership"
  ADD COLUMN "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "endedAt" TIMESTAMP(3),
  ADD COLUMN "endedBy" "MembershipEndedBy",
  ADD COLUMN "endedById" UUID,
  ADD COLUMN "endReason" TEXT;

UPDATE "HospitalMembership" SET "joinedAt" = "createdAt";
UPDATE "HospitalMembership" SET "endedAt" = now() WHERE "active" = false;

UPDATE "HospitalMembership"
   SET "active" = false, "endedAt" = now(), "endedBy" = 'ADMIN', "endReason" = 'The hospital staff role was retired'
 WHERE "role" = 'STAFF';
UPDATE "Invite" SET "revokedAt" = now() WHERE "role" = 'STAFF' AND "acceptedAt" IS NULL AND "revokedAt" IS NULL;

ALTER TYPE "MembershipRole" RENAME TO "MembershipRole_old";
CREATE TYPE "MembershipRole" AS ENUM ('ADMIN', 'DOCTOR');
ALTER TABLE "HospitalMembership" ALTER COLUMN "role" TYPE "MembershipRole"
  USING (CASE WHEN "role"::text = 'STAFF' THEN 'ADMIN' ELSE "role"::text END)::"MembershipRole";
ALTER TABLE "Invite" ALTER COLUMN "role" TYPE "MembershipRole"
  USING (CASE WHEN "role"::text = 'STAFF' THEN 'ADMIN' ELSE "role"::text END)::"MembershipRole";
DROP TYPE "MembershipRole_old";
