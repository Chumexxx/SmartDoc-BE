-- CreateEnum
CREATE TYPE "CallRecordingStatus" AS ENUM ('OFF', 'REQUESTED', 'DECLINED', 'RECORDING', 'PROCESSING', 'SAVED', 'FAILED');

-- AlterTable
ALTER TABLE "Call" ADD COLUMN     "doctorConsentAt" TIMESTAMP(3),
ADD COLUMN     "patientConsentAt" TIMESTAMP(3),
ADD COLUMN     "recordingAttachmentId" UUID,
ADD COLUMN     "recordingEgressId" TEXT,
ADD COLUMN     "recordingEndedAt" TIMESTAMP(3),
ADD COLUMN     "recordingRequestedById" UUID,
ADD COLUMN     "recordingStartedAt" TIMESTAMP(3),
ADD COLUMN     "recordingStatus" "CallRecordingStatus" NOT NULL DEFAULT 'OFF';

-- CreateIndex
CREATE UNIQUE INDEX "Call_recordingEgressId_key" ON "Call"("recordingEgressId");

-- CreateIndex
CREATE UNIQUE INDEX "Call_recordingAttachmentId_key" ON "Call"("recordingAttachmentId");

-- AddForeignKey
ALTER TABLE "Call" ADD CONSTRAINT "Call_recordingAttachmentId_fkey" FOREIGN KEY ("recordingAttachmentId") REFERENCES "Attachment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

