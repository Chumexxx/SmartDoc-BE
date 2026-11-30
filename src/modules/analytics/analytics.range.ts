import { z } from 'zod';
import { badRequest } from '../../core/errors/app-error.js';

/**
 * Period / comparison / bucket maths for every analytics endpoint. Pure functions of (query, now), so all
 * sections resolve a request identically and the logic is unit-testable.
 *
 * Everything is Africa/Lagos (UTC+1, no daylight saving). A "day" is a Lagos calendar day (YYYY-MM-DD);
 * Lagos midnight is 23:00 UTC the evening before.
 */
export const TZ = 'Africa/Lagos';
const DAY = 86400_000;
const LAGOS_OFFSET = 3600_000;
const MAX_DAYS = 800;

export const PERIODS = ['today', 'last_7', 'last_30', 'last_90', 'month', 'quarter', 'year', 'custom'] as const;
export const COMPARES = ['none', 'previous_period', 'previous_year'] as const;
export const GROUPS = ['auto', 'day', 'week', 'month'] as const;

export const rangeQuery = z.object({
  period: z.enum(PERIODS).default('last_30'),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  compare: z.enum(COMPARES).default('previous_period'),
  groupBy: z.enum(GROUPS).default('auto'),
});
export type RangeQuery = z.output<typeof rangeQuery>;

export interface Window {
  fromDate: string; // inclusive, Lagos day
  toDate: string; // inclusive, Lagos day
  from: Date; // Lagos midnight of fromDate
  toExclusive: Date; // Lagos midnight after toDate
}
export interface ResolvedRange extends Window {
  period: (typeof PERIODS)[number];
  days: number;
  groupBy: 'day' | 'week' | 'month';
  compare: (typeof COMPARES)[number];
  previous: Window | null;
  /** Bucket start keys (YYYY-MM-DD) so series can be zero-filled. */
  buckets: string[];
}

const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const ymdMs = (d: string) => Date.parse(`${d}T00:00:00Z`);
export const lagosToday = (now = new Date()) => ymd(now.getTime() + LAGOS_OFFSET);
const addDays = (d: string, n: number) => ymd(ymdMs(d) + n * DAY);
const daysBetween = (a: string, b: string) => Math.round((ymdMs(b) - ymdMs(a)) / DAY) + 1;

function window(fromDate: string, toDate: string): Window {
  return { fromDate, toDate, from: new Date(ymdMs(fromDate) - LAGOS_OFFSET), toExclusive: new Date(ymdMs(toDate) + DAY - LAGOS_OFFSET) };
}

function startOf(unit: 'day' | 'week' | 'month', d: string) {
  const t = new Date(ymdMs(d));
  if (unit === 'month') return ymd(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1));
  if (unit === 'week') return addDays(d, -((t.getUTCDay() + 6) % 7)); // ISO week: Monday (matches Postgres date_trunc)
  return d;
}

function bucketKeys(unit: 'day' | 'week' | 'month', from: string, to: string) {
  const out: string[] = [];
  let cur = startOf(unit, from);
  while (cur <= to) {
    out.push(cur);
    if (unit === 'day') cur = addDays(cur, 1);
    else if (unit === 'week') cur = addDays(cur, 7);
    else {
      const t = new Date(ymdMs(cur));
      cur = ymd(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1));
    }
  }
  return out;
}

export function resolveRange(q: RangeQuery, now = new Date()): ResolvedRange {
  const today = lagosToday(now);
  const t = new Date(ymdMs(today));
  let fromDate: string;
  let toDate = today;
  switch (q.period) {
    case 'today': fromDate = today; break;
    case 'last_7': fromDate = addDays(today, -6); break;
    case 'last_30': fromDate = addDays(today, -29); break;
    case 'last_90': fromDate = addDays(today, -89); break;
    case 'month': fromDate = ymd(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1)); break;
    case 'quarter': fromDate = ymd(Date.UTC(t.getUTCFullYear(), Math.floor(t.getUTCMonth() / 3) * 3, 1)); break;
    case 'year': fromDate = ymd(Date.UTC(t.getUTCFullYear(), 0, 1)); break;
    case 'custom':
      if (!q.from || !q.to) throw badRequest('A custom period needs both from and to dates');
      if (q.from > q.to) throw badRequest('from must be on or before to');
      if (q.to > today) throw badRequest('to cannot be in the future');
      fromDate = q.from;
      toDate = q.to;
  }
  const days = daysBetween(fromDate, toDate);
  if (days > MAX_DAYS) throw badRequest(`A period can be at most ${MAX_DAYS} days`);

  let groupBy: ResolvedRange['groupBy'];
  if (q.groupBy === 'auto') groupBy = days <= 45 ? 'day' : days <= 200 ? 'week' : 'month';
  else {
    if (q.groupBy === 'day' && days > 120) throw badRequest('Daily buckets are limited to 120 days; use week or month');
    groupBy = q.groupBy;
  }

  let previous: Window | null = null;
  if (q.compare === 'previous_period') previous = window(addDays(fromDate, -days), addDays(fromDate, -1));
  if (q.compare === 'previous_year') {
    const shift = (d: string) => { const x = new Date(ymdMs(d)); return ymd(Date.UTC(x.getUTCFullYear() - 1, x.getUTCMonth(), x.getUTCDate())); };
    previous = window(shift(fromDate), shift(toDate));
  }

  return { period: q.period, ...window(fromDate, toDate), days, groupBy, compare: q.compare, previous, buckets: bucketKeys(groupBy, fromDate, toDate) };
}

export const rangeDto = z.object({
  period: z.enum(PERIODS),
  from: z.string(),
  to: z.string(),
  days: z.number(),
  groupBy: z.enum(['day', 'week', 'month']),
  compare: z.enum(COMPARES),
  previousFrom: z.string().nullable(),
  previousTo: z.string().nullable(),
  tz: z.literal(TZ),
});
export const toRangeDto = (r: ResolvedRange) => ({
  period: r.period,
  from: r.fromDate,
  to: r.toDate,
  days: r.days,
  groupBy: r.groupBy,
  compare: r.compare,
  previousFrom: r.previous?.fromDate ?? null,
  previousTo: r.previous?.toDate ?? null,
  tz: TZ as typeof TZ,
});
