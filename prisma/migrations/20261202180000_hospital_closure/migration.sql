-- A hospital can close its SmartDoc account; all members lose access at that moment.
ALTER TABLE "Hospital" ADD COLUMN "closedAt" TIMESTAMP(3), ADD COLUMN "closedById" UUID, ADD COLUMN "closedReason" TEXT;
