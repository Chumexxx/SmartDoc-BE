-- Tamper-evident hash chain for the audit log (see src/modules/audit/audit.service.ts).
-- Adding nullable columns does not touch existing rows, so the append-only trigger is not affected.
ALTER TABLE "AuditLog" ADD COLUMN "prevHash" TEXT;
ALTER TABLE "AuditLog" ADD COLUMN "hash" TEXT;
CREATE UNIQUE INDEX "AuditLog_hash_key" ON "AuditLog"("hash");
