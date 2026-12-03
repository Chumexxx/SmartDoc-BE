-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "whatsappPendingAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "OtpCode_codeHash_idx" ON "OtpCode"("codeHash");

