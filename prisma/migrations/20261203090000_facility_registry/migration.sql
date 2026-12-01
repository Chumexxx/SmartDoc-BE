-- Nigeria's Health Facility Registry, imported by SmartDoc admins. Hospitals register as one of these facilities.
CREATE TABLE "FacilityRegistryEntry" (
    "id" UUID NOT NULL,
    "facilityCode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "lga" TEXT,
    "ownership" TEXT,
    "facilityLevel" TEXT,
    "operationalStatus" TEXT,
    "registrationStatus" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "address" TEXT,
    "source" TEXT NOT NULL DEFAULT 'HFR',
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FacilityRegistryEntry_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FacilityRegistryEntry_facilityCode_key" ON "FacilityRegistryEntry"("facilityCode");
CREATE INDEX "FacilityRegistryEntry_state_idx" ON "FacilityRegistryEntry"("state");

-- One SmartDoc account per facility
ALTER TABLE "Hospital" ADD COLUMN "registryEntryId" UUID;
CREATE UNIQUE INDEX "Hospital_registryEntryId_key" ON "Hospital"("registryEntryId");
ALTER TABLE "Hospital" ADD CONSTRAINT "Hospital_registryEntryId_fkey" FOREIGN KEY ("registryEntryId") REFERENCES "FacilityRegistryEntry"("id") ON DELETE SET NULL ON UPDATE CASCADE;
