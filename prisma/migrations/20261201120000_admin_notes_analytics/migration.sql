-- Internal admin notes on accounts.
CREATE TABLE "AdminNote" (
    "id" UUID NOT NULL,
    "targetUserId" UUID NOT NULL,
    "authorId" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AdminNote_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AdminNote_targetUserId_createdAt_idx" ON "AdminNote"("targetUserId", "createdAt");
ALTER TABLE "AdminNote" ADD CONSTRAINT "AdminNote_targetUserId_fkey" FOREIGN KEY ("targetUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AdminNote" ADD CONSTRAINT "AdminNote_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Indexes for analytics range scans.
CREATE INDEX "Encounter_createdAt_idx" ON "Encounter"("createdAt");
CREATE INDEX "Handoff_createdAt_idx" ON "Handoff"("createdAt");
CREATE INDEX "Payment_createdAt_idx" ON "Payment"("createdAt");
CREATE INDEX "User_createdAt_idx" ON "User"("createdAt");
