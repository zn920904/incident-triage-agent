// Prometheus metric source: the same MetricSource contract, answered with PromQL range queries against a local
// Prometheus loaded by scripts/seed-prometheus.mjs. Series (one sample per 5-minute bucket, at its start + 1 s):
//   triage_http_requests{service, tenant, status_class}   requests in the bucket
//   triage_http_latency_ms{service, tenant, le}           requests at or under le ms, cumulative over le
// Each step's value is sum_over_time over the step, evaluated at the step's end: exact counts, no extrapolation.
// A last step cut short by the window's end is evaluated at the end instead, over just the part inside the window,
// so a window ending in the past counts what the file source counts (buckets starting before the end).
// p95 is histogram_quantile over the summed buckets, the computation the file source copies. Read-only: only
// GET /api/v1/query_range and /api/v1/query are called.
import { MetricSourceUnavailableError, STEPS, stepMs, stepStarts, type MetricPoint, type MetricQuery, type MetricSource, type Step } from "./types.js";

const SAFE_VALUE = /^[a-z0-9][a-z0-9-]*$/; // every label value the tools produce; nothing to escape
const LOOKBACK = "10d"; // how far stats() looks for series (the data covers 7 days)
const TIMEOUT_MS = 10_000;

export class PromqlError extends Error {}

const range = (s: Step) => (STEPS[s] % 60 === 0 ? `${STEPS[s] / 60}h` : `${STEPS[s]}m`);

export function toPromql(q: MetricQuery, rangeOverride?: string): string[] {
  for (const v of [q.service, q.tenantId ?? "x"]) if (!SAFE_VALUE.test(v)) throw new PromqlError(`not a valid label value: "${v}"`);
  const labels = [`service="${q.service}"`, ...(q.tenantId ? [`tenant="${q.tenantId}"`] : [])];
  const sel = (metric: string, extra: string[] = []) => `${metric}{${[...labels, ...extra].join(",")}}[${rangeOverride ?? range(q.step)}]`;
  return [
    `sum(sum_over_time(${sel("triage_http_requests")}))`,
    `sum(sum_over_time(${sel("triage_http_requests", ['status_class="5xx"'])}))`,
    `sum(sum_over_time(${sel("triage_http_requests", ['status_class="4xx"'])}))`,
    `histogram_quantile(0.95, sum by (le) (sum_over_time(${sel("triage_http_latency_ms")})))`,
  ];
}

interface PromResponse { status: string; error?: string; data?: { resultType: string; result: { metric: Record<string, string>; value?: [number, string]; values?: [number, string][] }[] } }

export class PrometheusMetricSource implements MetricSource {
  readonly name = "prometheus";
  readonly description: string;
  readonly queryLanguage = "PromQL";
  private base: string;

  constructor(url: string, private fetchImpl: typeof fetch = fetch) {
    let u: URL;
    try { u = new URL(url); } catch { throw new Error(`PROMETHEUS_URL is not a URL: "${url}"`); }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("PROMETHEUS_URL must start with http:// or https://");
    if (u.username || u.password) throw new Error("PROMETHEUS_URL must not contain credentials");
    this.base = u.origin;
    this.description = `Prometheus at ${u.origin}`;
  }

  explain(q: MetricQuery): string[] {
    return toPromql(q);
  }

  private async get(path: string, params: Record<string, string>): Promise<PromResponse["data"]> {
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new MetricSourceUnavailableError(`Prometheus at ${this.base} is not reachable. Start it with "docker compose up -d prometheus", then load the metrics with "npm run seed-prometheus".`);
    }
    let body: PromResponse;
    try { body = (await res.json()) as PromResponse; } catch { throw new MetricSourceUnavailableError(`Prometheus at ${this.base} answered ${res.status} without JSON.`); }
    if (!res.ok || body.status !== "success") throw new MetricSourceUnavailableError(`Prometheus at ${this.base} refused the query (${res.status}): ${String(body.error ?? "no detail").slice(0, 200)}`);
    return body.data;
  }

  /**
   * The four expressions, one value each per step start (null where the step has no value). Whole steps come from
   * one range query each, evaluated at every step's end. A last step that the window's end cuts short comes from an
   * instant query at the end + 999 ms over (step start + 999 ms, end + 999 ms]: with samples at bucket start + 1 s,
   * that holds exactly the buckets starting at or after the step start and before the end.
   */
  private async values(q: MetricQuery): Promise<(number | null)[][]> {
    const starts = stepStarts(q);
    const ms = stepMs(q.step);
    const end = q.to.getTime();
    const whole = starts.filter((t) => t + ms <= end);
    const cut = starts.length > whole.length ? starts[starts.length - 1] : undefined;
    const exprs = toPromql(q);
    const out = exprs.map(() => starts.map((): number | null => null));
    const take = (k: number, i: number, v: string) => { const n = Number(v); if (i >= 0 && i < starts.length && Number.isFinite(n)) out[k][i] = n; };
    await Promise.all(exprs.map(async (expr, k) => {
      if (whole.length) {
        const data = await this.get("/api/v1/query_range", { query: expr, start: String((whole[0] + ms) / 1000), end: String((whole[whole.length - 1] + ms) / 1000), step: String(ms / 1000) });
        for (const [ts, v] of data?.result?.[0]?.values ?? []) take(k, Math.round((ts * 1000 - ms - starts[0]) / ms), v);
      }
    }));
    if (cut !== undefined) {
      const partial = toPromql(q, `${end - cut}ms`);
      await Promise.all(partial.map(async (expr, k) => {
        const data = await this.get("/api/v1/query", { query: expr, time: String((end + 999) / 1000) });
        const v = data?.result?.[0]?.value;
        if (v) take(k, starts.length - 1, v[1]);
      }));
    }
    return out;
  }

  async query(q: MetricQuery): Promise<MetricPoint[]> {
    const [total, e5, e4, p95] = await this.values(q);
    return stepStarts(q).map((t, i) => ({
      t: new Date(t).toISOString(),
      requests: total[i] ?? 0,
      errors5xx: e5[i] ?? 0,
      errors4xx: e4[i] ?? 0,
      p95LatencyMs: p95[i] === null ? null : Math.round(p95[i]!),
    }));
  }

  async stats() {
    // evaluated 5 minutes ahead: the subqueries below sample every 5 minutes, and the newest bucket's sample (at its
    // start + 1 s) is only seen by a step after it, which may not have passed yet right after a seed
    const now = String(Date.now() / 1000 + 300);
    const [pairs, newest, oldest, samples] = await Promise.all([
      this.get("/api/v1/query", { query: `count by (service, tenant) (count_over_time(triage_http_requests[${LOOKBACK}]))`, time: now }),
      this.get("/api/v1/query", { query: `max(max_over_time(timestamp(triage_http_requests)[${LOOKBACK}:5m]))`, time: now }),
      this.get("/api/v1/query", { query: `min(min_over_time(timestamp(triage_http_requests)[${LOOKBACK}:5m]))`, time: now }),
      this.get("/api/v1/query", { query: `sum(count_over_time(triage_http_requests[${LOOKBACK}]))`, time: now }),
    ]);
    const list = pairs?.result ?? [];
    const at = (d: PromResponse["data"]) => {
      const v = Number(d?.result?.[0]?.value?.[1]);
      return Number.isFinite(v) ? new Date(Math.floor(v / 300) * 300_000).toISOString() : undefined; // the bucket start
    };
    return {
      rows: Number(samples?.result?.[0]?.value?.[1] ?? 0),
      services: [...new Set(list.map((r) => r.metric.service))].sort(),
      tenants: [...new Set(list.map((r) => r.metric.tenant))].sort(),
      oldest: at(oldest),
      newest: at(newest),
    };
  }
}
