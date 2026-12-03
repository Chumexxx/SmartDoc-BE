/** Dose times (hour of day, Lagos time) for "N times a day". */
export const DOSE_HOURS: Record<number, number[]> = { 1: [8], 2: [8, 20], 3: [8, 14, 20], 4: [8, 12, 16, 20] };

/** Nigeria is UTC+1 all year (no daylight saving). */
const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Longest course reminders are scheduled for in one go. */
export const MAX_REMINDER_DAYS = 60;

/** Midnight (Lagos) of the day `d` falls on, as a UTC timestamp. */
export function lagosMidnight(d: Date) {
  const local = new Date(d.getTime() + LAGOS_OFFSET_MS);
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - LAGOS_OFFSET_MS;
}

/**
 * When each dose is due: `timesPerDay × durationDays` doses, starting at the next dose time after `from`
 * (a prescription issued at 15:00 for twice a day starts at 20:00 today).
 */
export function doseTimes(from: Date, timesPerDay: number, durationDays: number): Date[] {
  const hours = DOSE_HOURS[timesPerDay];
  if (!hours || durationDays < 1) return [];
  const total = hours.length * Math.min(durationDays, MAX_REMINDER_DAYS);
  const start = lagosMidnight(from);
  const out: Date[] = [];
  for (let day = 0; out.length < total; day++) {
    for (const h of hours) {
      const t = start + day * DAY_MS + h * 60 * 60 * 1000;
      if (t > from.getTime() && out.length < total) out.push(new Date(t));
    }
  }
  return out;
}

/** A reminder is only sent within this long after its time; older ones are skipped rather than sent late. */
export const REMINDER_GRACE_MS = 2 * 60 * 60 * 1000;
