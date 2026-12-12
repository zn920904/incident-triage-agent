// L7 metrics: request counts by status class and a latency histogram, per service and tenant, in 5-minute buckets.
// The same shape a Prometheus exporter would expose (http_requests_total and http_request_duration_seconds), kept
// as per-bucket increases. Metrics carry no log text and no personal data: service, tenant, counts and latencies.
import type { LogRecord } from "../sources/types.js";

export const BUCKET_MS = 5 * 60_000; // resolution of the stored data
// Upper bounds of the latency histogram, in milliseconds; the last bucket (+Inf) is implicit
export const LATENCY_BOUNDS_MS = [50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 300_000, 900_000] as const;

// Steps a query may ask for, smallest first; data is stored at 5 minutes, so every step is a multiple of it
export const STEPS = { "5m": 5, "15m": 15, "30m": 30, "1h": 60, "3h": 180, "6h": 360 } as const;
export type Step = keyof typeof STEPS;
export const stepMs = (s: Step) => STEPS[s] * 60_000;
export const MAX_POINTS = 120; // the automatic step keeps a series at or under this many points

/** One 5-minute bucket for one service and tenant. latency[i] counts requests in bucket i (last = +Inf). */
export interface MetricRow {
  t: string; // bucket start, ISO 8601, a multiple of 5 minutes
  service: string;
  tenant_id: string;
  requests: number;
  status2xx: number;
  status4xx: number;
  status5xx: number;
  latency: number[]; // LATENCY_BOUNDS_MS.length + 1 counts, not cumulative
}

export interface MetricQuery {
  service: string;
  tenantId?: string; // absent: all tenants together
  from: Date; // aligned down to a multiple of the step
  to: Date;
  step: Step;
}

/** One step of a series. p95LatencyMs is null when the step had no requests. */
export interface MetricPoint {
  t: string;
  requests: number;
  errors5xx: number;
  errors4xx: number;
  p95LatencyMs: number | null;
}

export interface MetricSource {
  readonly name: string; // e.g. "metrics-file", "oci-monitoring-mock"
  readonly description: string;
  readonly queryLanguage?: string;
  explain?(q: MetricQuery): string[]; // the backend's own queries for q, as they would be sent
  query(q: MetricQuery): Promise<MetricPoint[]>; // one point per step from the aligned start, oldest first
  stats(): Promise<{ rows: number; services: string[]; tenants: string[]; oldest?: string; newest?: string }>;
}

// The source cannot answer (no metrics file, backend down). The message names the fix and holds no credential.
export class MetricSourceUnavailableError extends Error {}

const SERVICE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const isMetricRow = (v: unknown): v is MetricRow => {
  const r = v as MetricRow;
  return !!r && typeof r.t === "string" && !Number.isNaN(Date.parse(r.t)) && typeof r.service === "string" && SERVICE.test(r.service)
    && typeof r.tenant_id === "string" && [r.requests, r.status2xx, r.status4xx, r.status5xx].every((n) => Number.isInteger(n) && n >= 0)
    && Array.isArray(r.latency) && r.latency.length === LATENCY_BOUNDS_MS.length + 1 && r.latency.every((n) => Number.isInteger(n) && n >= 0);
};

/** The bucket index for a latency: the first upper bound at or above it, else +Inf. */
export const latencyBucket = (ms: number) => {
  const i = LATENCY_BOUNDS_MS.findIndex((b) => ms <= b);
  return i < 0 ? LATENCY_BOUNDS_MS.length : i;
};

/**
 * The q-quantile of a latency histogram, as Prometheus's histogram_quantile computes it: find the bucket that holds
 * the rank, then interpolate linearly inside it (the first bucket starts at 0). A rank in the +Inf bucket returns the
 * largest finite bound. null for an empty histogram.
 */
export function histogramQuantile(q: number, counts: number[]): number | null {
  const total = counts.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const rank = q * total;
  let below = 0;
  for (let i = 0; i < counts.length; i++) {
    if (below + counts[i] >= rank && counts[i] > 0) {
      if (i === LATENCY_BOUNDS_MS.length) return LATENCY_BOUNDS_MS[LATENCY_BOUNDS_MS.length - 1];
      const lower = i === 0 ? 0 : LATENCY_BOUNDS_MS[i - 1];
      const upper = LATENCY_BOUNDS_MS[i];
      return Math.round(lower + (upper - lower) * ((rank - below) / counts[i]));
    }
    below += counts[i];
  }
  return LATENCY_BOUNDS_MS[LATENCY_BOUNDS_MS.length - 1];
}

/**
 * Metric rows from request log records, as an exporter in each service would count them: every record with an
 * HTTP status is one request. Records without a status (debug hops, queue and job warnings) are not requests.
 * A request without a latency counts in the lowest latency bucket.
 */
export function deriveMetricRows(records: LogRecord[]): MetricRow[] {
  const rows = new Map<string, MetricRow>();
  for (const r of records) {
    if (typeof r.status !== "number") continue;
    const t = new Date(Math.floor(Date.parse(r.timestamp) / BUCKET_MS) * BUCKET_MS).toISOString();
    const key = `${t}|${r.service}|${r.tenant_id}`;
    let row = rows.get(key);
    if (!row) {
      row = { t, service: r.service, tenant_id: r.tenant_id, requests: 0, status2xx: 0, status4xx: 0, status5xx: 0, latency: new Array(LATENCY_BOUNDS_MS.length + 1).fill(0) };
      rows.set(key, row);
    }
    row.requests++;
    if (r.status >= 500) row.status5xx++;
    else if (r.status >= 400) row.status4xx++;
    else row.status2xx++;
    row.latency[latencyBucket(r.latencyMs ?? 0)]++;
  }
  return [...rows.values()].sort((a, b) => a.t.localeCompare(b.t) || a.service.localeCompare(b.service) || a.tenant_id.localeCompare(b.tenant_id));
}

/** Step starts from from (aligned down to the step) up to to, as epoch milliseconds. */
export function stepStarts(q: MetricQuery): number[] {
  const ms = stepMs(q.step);
  const out: number[] = [];
  for (let t = Math.floor(q.from.getTime() / ms) * ms; t < q.to.getTime(); t += ms) out.push(t);
  return out;
}

/** The step to use when none is given: the smallest that keeps the series at or under MAX_POINTS. */
export function autoStep(from: Date, to: Date): Step {
  const span = to.getTime() - from.getTime();
  return (Object.keys(STEPS) as Step[]).find((s) => span / stepMs(s) <= MAX_POINTS) ?? "6h";
}
