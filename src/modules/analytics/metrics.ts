import { z } from 'zod';
import { env } from '../../config/env.js';

/** Every number on the analytics screens: this period, the comparison period, and the change. */
export const metricDto = z.object({
  current: z.number().nullable(),
  previous: z.number().nullable(),
  change: z.number().nullable(),
  /** Percentage change; null when there's no comparison or the previous value was 0. */
  changePct: z.number().nullable(),
});
export type Metric = z.infer<typeof metricDto>;

export const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
export const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
export const numOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));
/** Percentage with one decimal; null when the denominator is zero. */
export const pct = (n: number, d: number) => (d > 0 ? round((n / d) * 100, 1) : null);

export function metric(current: number | null, previous?: number | null, decimals = 2): Metric {
  const cur = current === null ? null : round(current, decimals);
  const prev = previous === undefined || previous === null ? null : round(previous, decimals);
  if (cur === null || prev === null) return { current: cur, previous: prev, change: null, changePct: null };
  return { current: cur, previous: prev, change: round(cur - prev, decimals), changePct: prev === 0 ? null : round(((cur - prev) / Math.abs(prev)) * 100, 1) };
}

/** Build {key: Metric} from two flat records (previous null → no comparison). */
export function compare<K extends string>(cur: Record<K, number | null>, prev: Record<K, number | null> | null): Record<K, Metric> {
  const out = {} as Record<K, Metric>;
  for (const k of Object.keys(cur) as K[]) out[k] = metric(cur[k], prev ? prev[k] : undefined, k.endsWith('Pct') ? 1 : 2);
  return out;
}

export const distributionDto = z.object({ n: z.number(), avg: z.number().nullable(), p50: z.number().nullable(), p90: z.number().nullable() });
export type Distribution = z.infer<typeof distributionDto>;
export const toDistribution = (r: { n?: unknown; avg?: unknown; p50?: unknown; p90?: unknown } | undefined): Distribution => ({
  n: num(r?.n),
  avg: r?.avg == null ? null : round(Number(r.avg), 0),
  p50: r?.p50 == null ? null : round(Number(r.p50), 0),
  p90: r?.p90 == null ? null : round(Number(r.p90), 0),
});

// ─── Small TTL cache: dashboards re-request the same sections often ───────────────
const store = new Map<string, { at: number; value: unknown }>();
const ttlMs = () => (env.isTest ? 0 : 60_000);
export async function cached<T>(key: string, compute: () => Promise<T>): Promise<T> {
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < ttlMs()) return hit.value as T;
  const value = await compute();
  if (ttlMs() > 0) {
    store.set(key, { at: Date.now(), value });
    if (store.size > 500) store.delete(store.keys().next().value!);
  }
  return value;
}
