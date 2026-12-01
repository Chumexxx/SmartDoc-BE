import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { memoryUpload } from '../integrations/storage.js';
import { otpLimiter } from '../middleware/rate-limit.middleware.js';
import { facilityRegistryController as c } from '../controllers/facility-registry.controller.js';
import { importRegistry, registryStats, searchFacilities } from '../dtos/facility-registry.dto.js';

/** Public: find your facility when registering a hospital. */
export const facilitiesRouter = Router();

defineRoute(facilitiesRouter, '/facilities', {
  ...searchFacilities,
  method: 'get',
  path: '',
  tags: ['Facility registry'],
  public: true,
  middleware: [otpLimiter],
  summary: 'Search the national health facility registry by name or facility code (hospitals register as one of these)',
  handler: c.search,
});

/** Admins: keep SmartDoc's copy of the registry up to date. */
export const facilityRegistryAdminRouter = Router();
const M = '/admin/facility-registry';
const base = { tags: ['Admin', 'Facility registry'], admin: true as const };

defineRoute(facilityRegistryAdminRouter, M, {
  ...base,
  ...registryStats,
  method: 'get',
  path: '',
  permissions: ['admin:hospitals:verify'],
  summary: 'How many registry facilities are loaded, how many have SmartDoc accounts, and when it was last imported',
  handler: c.stats,
});

defineRoute(facilityRegistryAdminRouter, M, {
  ...base,
  ...importRegistry,
  method: 'post',
  path: '/import',
  permissions: ['admin:hospitals:verify'],
  multipart: true,
  middleware: [memoryUpload(50).single('file')],
  summary: 'Import or refresh the registry from an HFR export (CSV or Excel). Facilities are matched by facility code; existing ones are updated.',
  handler: c.import,
});
