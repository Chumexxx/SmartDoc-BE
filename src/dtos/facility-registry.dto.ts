import { z } from 'zod';

export const facilityDto = z.object({
  facilityCode: z.string(),
  name: z.string(),
  state: z.string(),
  lga: z.string().nullable(),
  ownership: z.string().nullable(),
  facilityLevel: z.string().nullable(),
  /** False when the facility already has a SmartDoc account or the registry lists it as closed / unlicensed. */
  available: z.boolean(),
});

/** Registry details shown to admins next to a hospital awaiting verification. */
export const registryMatchDto = z
  .object({
    facilityCode: z.string(),
    name: z.string(),
    state: z.string(),
    lga: z.string().nullable(),
    ownership: z.string().nullable(),
    facilityLevel: z.string().nullable(),
    operationalStatus: z.string().nullable(),
    registrationStatus: z.string().nullable(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    source: z.string(),
  })
  .nullable();

// ─── Contracts ─────────────────────────────────────────────────────────────

export const searchFacilities = {
  query: z.object({
    q: z.string().trim().min(2).max(120),
    state: z.string().trim().max(60).optional(),
    limit: z.coerce.number().int().min(1).max(25).default(10),
  }),
  response: z.array(facilityDto),
};

export const importRegistry = {
  body: z.object({}),
  response: z.object({ created: z.number(), updated: z.number(), skippedCount: z.number(), skipped: z.array(z.object({ row: z.number(), reason: z.string() })) }),
};

export const registryStats = {
  response: z.object({ total: z.number(), claimed: z.number(), lastImportAt: z.string().nullable(), byState: z.array(z.object({ state: z.string(), facilities: z.number() })) }),
};
