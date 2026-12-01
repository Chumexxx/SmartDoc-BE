-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "speechAttachmentId" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "Message_speechAttachmentId_key" ON "Message"("speechAttachmentId");

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_speechAttachmentId_fkey" FOREIGN KEY ("speechAttachmentId") REFERENCES "Attachment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

