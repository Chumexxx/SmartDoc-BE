/**
 * Import (or refresh) SmartDoc's copy of Nigeria's Health Facility Registry from an export file.
 *
 *   npm run registry:import -- path/to/hfr-export.csv      (CSV or .xlsx)
 *
 * Get the export from the Federal Ministry of Health's Health Facility Registry (hfr.health.gov.ng → facility
 * download), or from your state's registry. Facilities are matched by facility code, so re-running it with a newer
 * export updates names, statuses and contacts without touching which facilities already have SmartDoc accounts.
 * Admins can do the same from the web console (Verification → Facility registry).
 */
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { prisma } from '../database/prisma.js';
import { parseRegistryFile } from '../services/facility-registry.service.js';
import { facilityRegistryRepository } from '../repositories/facility-registry.repository.js';

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: npm run registry:import -- <export.csv | export.xlsx>');
  const mime = extname(file).toLowerCase() === '.xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv';
  const { rows, skipped } = parseRegistryFile(readFileSync(file), mime);
  if (!rows.length) throw new Error('No usable facilities found. The file needs facility code, name and state columns.');
  const { created, updated } = await facilityRegistryRepository.upsertMany(rows);
  console.log(`Facility registry: ${created} added, ${updated} updated, ${skipped.length} rows skipped.`);
  for (const s of skipped.slice(0, 20)) console.log(`  row ${s.row}: ${s.reason}`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
