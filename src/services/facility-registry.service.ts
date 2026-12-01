import { parse } from 'csv-parse/sync';
import XLSX from 'xlsx';
import { badRequest, conflict } from '../errors/app-error.js';
import type { RequestMeta } from '../models/request.model.js';
import { ROSTER_TYPES, sniffType } from '../integrations/storage.js';
import { facilityRegistryRepository as repo, type RegistryRow } from '../repositories/facility-registry.repository.js';
import { audit } from './audit.service.js';

/** Facilities that can't be registered on SmartDoc: closed or not licensed in the registry. */
const INACTIVE = /closed|non[- ]?functional|not functional|inactive|suspended|revoked|unlicen/i;
const MAX_ROWS = 100_000;

/** Accepts the column names used by HFR exports and the common variants (case, spaces and punctuation ignored). */
const COLUMNS: Record<keyof RegistryRow, string[]> = {
  facilityCode: ['facilitycode', 'code', 'hfrcode', 'facilityid', 'uniqueid', 'facilityuid'],
  name: ['facilityname', 'name', 'healthfacilityname'],
  state: ['state', 'statename'],
  lga: ['lga', 'lganame', 'localgovernmentarea'],
  ownership: ['ownership', 'ownershiptype', 'facilityownership'],
  facilityLevel: ['facilitylevel', 'level', 'levelofcare', 'facilitytype'],
  operationalStatus: ['operationalstatus', 'status', 'operationstatus', 'functionalstatus'],
  registrationStatus: ['registrationstatus', 'licensestatus', 'licencestatus', 'accreditationstatus'],
  phone: ['phone', 'phonenumber', 'telephone', 'contactphone'],
  email: ['email', 'emailaddress', 'contactemail'],
  address: ['address', 'streetaddress', 'physicaladdress'],
  source: ['source'],
};
const key = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '');
const clean = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v).trim();
  return s ? s.slice(0, 300) : undefined;
};

/** Turn an uploaded registry export (CSV or Excel) into rows, reporting rows that can't be used. */
export function parseRegistryFile(buffer: Buffer, mimeType: string): { rows: RegistryRow[]; skipped: { row: number; reason: string }[] } {
  let raw: Record<string, unknown>[];
  if (mimeType.includes('spreadsheetml') || mimeType.includes('ms-excel') || mimeType === 'application/zip') {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const sheet = wb.Sheets[wb.SheetNames[0]!];
    raw = sheet ? XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet) : [];
  } else {
    raw = parse(buffer, { columns: true, skip_empty_lines: true, trim: true, bom: true, relax_column_count: true }) as Record<string, unknown>[];
  }
  if (raw.length > MAX_ROWS) throw badRequest(`A registry file can contain at most ${MAX_ROWS.toLocaleString()} facilities`);

  const rows: RegistryRow[] = [];
  const skipped: { row: number; reason: string }[] = [];
  const seen = new Set<string>();
  raw.forEach((r, i) => {
    const n = new Map(Object.entries(r).map(([k, v]) => [key(k), v]));
    const pick = (field: keyof RegistryRow) => clean(COLUMNS[field].map((c) => n.get(c)).find((v) => clean(v) !== undefined));
    const facilityCode = pick('facilityCode');
    const name = pick('name');
    const state = pick('state');
    if (!facilityCode || !name || !state) return void skipped.push({ row: i + 2, reason: 'Missing facility code, name or state' });
    if (seen.has(facilityCode.toUpperCase())) return void skipped.push({ row: i + 2, reason: `Duplicate facility code ${facilityCode}` });
    seen.add(facilityCode.toUpperCase());
    rows.push({
      facilityCode,
      name,
      state,
      lga: pick('lga'),
      ownership: pick('ownership'),
      facilityLevel: pick('facilityLevel'),
      operationalStatus: pick('operationalStatus'),
      registrationStatus: pick('registrationStatus'),
      phone: pick('phone'),
      email: pick('email')?.toLowerCase(),
      address: pick('address'),
      source: pick('source') ?? 'HFR',
    });
  });
  return { rows, skipped };
}

/**
 * The national Health Facility Registry, imported by SmartDoc admins. Hospitals can only register as a facility listed
 * here, once per facility, so nobody can register a hospital that doesn't exist or impersonate one that has an account.
 */
export const facilityRegistryService = {
  /** Public search for the registration form. */
  async search(q: string, state: string | undefined, limit: number) {
    return (await repo.search(q.trim(), state, limit)).map((f) => ({
      facilityCode: f.facilityCode,
      name: f.name,
      state: f.state,
      lga: f.lga,
      ownership: f.ownership,
      facilityLevel: f.facilityLevel,
      available: !(f.hospital && !f.hospital.closedAt) && !INACTIVE.test(`${f.operationalStatus ?? ''} ${f.registrationStatus ?? ''}`),
    }));
  },

  /** The facility a new hospital account is registering as, if it may. */
  async forRegistration(facilityCode: string) {
    const f = await repo.byCode(facilityCode);
    if (!f) throw badRequest('That facility code is not in the national health facility registry. Search for your facility by name, or contact SmartDoc support if it is missing.');
    if (INACTIVE.test(`${f.operationalStatus ?? ''} ${f.registrationStatus ?? ''}`)) throw badRequest('The registry lists this facility as closed or not licensed. Contact SmartDoc support if this is wrong.');
    if (f.hospital && !f.hospital.closedAt) throw conflict('This facility already has a SmartDoc account. Ask its administrator to invite you, or contact SmartDoc support if you believe this is wrong.');
    return f;
  },

  async importFile(meta: RequestMeta, file: Express.Multer.File | undefined) {
    if (!file) throw badRequest('Attach the registry export (CSV or Excel)');
    const mime = await sniffType(file, [...ROSTER_TYPES, 'application/zip']);
    const { rows, skipped } = parseRegistryFile(file.buffer, mime);
    if (!rows.length) throw badRequest('No usable facilities found. The file needs facility code, name and state columns.');
    const r = await repo.upsertMany(rows);
    await audit(meta, { action: 'admin.registry.import', resourceType: 'facility_registry', metadata: { ...r, skipped: skipped.length, file: file.originalname } });
    return { ...r, skipped: skipped.slice(0, 200), skippedCount: skipped.length };
  },

  stats: async () => {
    const s = await repo.stats();
    return { ...s, lastImportAt: s.lastImportAt?.toISOString() ?? null };
  },
};
