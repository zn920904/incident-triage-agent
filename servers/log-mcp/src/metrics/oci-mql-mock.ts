// OCI Monitoring mock: the same MetricSource contract, answered the way OCI Monitoring would answer MQL queries.
// Each MetricQuery becomes four MQL strings (toMql): request count, 5xx count, 4xx count and p95 latency. Each
// string is then parsed and run against the generated metric rows (runMql), so the string is what executes.
// The time range is passed separately, as the OCI SummarizeMetricsData API takes startTime/endTime outside the query.
// MQL-style, not the full language: Metric[interval]{dim = "value", ...}.statistic() with the two metrics below,
// three dimensions, and the statistics sum() and percentile(q). Anything else is refused.
import { basename } from "node:path";
import { TENANT_ID } from "../sources/types.js";
import { pointsFromRows, readMetricFile, rowStats } from "./file.js";
import { LATENCY_BOUNDS_MS, STEPS, histogramQuantile, stepMs, stepStarts, type MetricPoint, type MetricQuery, type MetricRow, type MetricSource, type Step } from "./types.js";

export const NAMESPACE = "triage_app"; // stands in for the custom metric namespace and compartment
const METRICS = ["HttpRequestCount", "HttpRequestLatency"] as const;
const DIMENSIONS = ["service", "tenantId", "statusClass"] as const;
const STATUS_CLASSES = ["2xx", "4xx", "5xx"] as const;
const SAFE_VALUE = /^[a-z0-9][a-z0-9-]*$/; // every dimension value the tools produce; nothing to escape

export class MqlError extends Error {}

const interval = (s: Step) => (STEPS[s] % 60 === 0 ? `${STEPS[s] / 60}h` : `${STEPS[s]}m`);

export function toMql(q: MetricQuery): string[] {
  const dims = [`service = "${q.service}"`, ...(q.tenantId ? [`tenantId = "${q.tenantId}"`] : [])];
  const sel = (metric: string, extra: string[] = []) => `${metric}[${interval(q.step)}]{${[...dims, ...extra].join(", ")}}`;
  for (const v of [q.service, q.tenantId ?? "x"]) if (!SAFE_VALUE.test(v)) throw new MqlError(`not a valid dimension value: "${v}"`);
  return [
    `${sel("HttpRequestCount")}.sum()`,
    `${sel("HttpRequestCount", ['statusClass = "5xx"'])}.sum()`,
    `${sel("HttpRequestCount", ['statusClass = "4xx"'])}.sum()`,
    `${sel("HttpRequestLatency")}.percentile(0.95)`,
  ];
}

export interface ParsedMql { metric: (typeof METRICS)[number]; step: Step; dims: Partial<Record<(typeof DIMENSIONS)[number], string>>; stat: "sum" | "percentile"; q?: number }

export function parseMql(src: string): ParsedMql {
  const m = /^\s*([A-Za-z]+)\[(\d+)([mh])\]\{([^{}]*)\}\.(sum|percentile)\(([^()]*)\)\s*$/.exec(src);
  if (!m) throw new MqlError("expected Metric[interval]{dimension = \"value\", ...}.sum() or .percentile(q)");
  const [, metric, n, unit, body, stat, arg] = m;
  if (metric !== "HttpRequestCount" && metric !== "HttpRequestLatency") throw new MqlError(`unknown metric "${metric}"`);
  const minutes = Number(n) * (unit === "h" ? 60 : 1);
  const step = (Object.keys(STEPS) as Step[]).find((s) => STEPS[s] === minutes);
  if (!step) throw new MqlError(`unsupported interval ${n}${unit}; use one of ${Object.keys(STEPS).join(", ")}`);
  const dims: ParsedMql["dims"] = {};
  for (const part of body.split(",").map((p) => p.trim()).filter(Boolean)) {
    const d = /^([A-Za-z]+)\s*=\s*"([^"]*)"$/.exec(part);
    if (!d) throw new MqlError(`expected dimension = "value", got ${JSON.stringify(part)}`);
    const [, key, value] = d;
    if (!(DIMENSIONS as readonly string[]).includes(key)) throw new MqlError(`unknown dimension "${key}"`);
    if (key in dims) throw new MqlError(`dimension "${key}" given twice`);
    if (!SAFE_VALUE.test(value)) throw new MqlError(`not a valid value for ${key}: ${JSON.stringify(value)}`);
    dims[key as keyof ParsedMql["dims"]] = value;
  }
  if (!dims.service) throw new MqlError("a query must name one service");
  if (dims.tenantId && !TENANT_ID.test(dims.tenantId)) throw new MqlError(`not a tenant id: "${dims.tenantId}"`);
  if (dims.statusClass && !(STATUS_CLASSES as readonly string[]).includes(dims.statusClass)) throw new MqlError(`statusClass must be one of ${STATUS_CLASSES.join(", ")}`);
  if (stat === "sum") {
    if (metric !== "HttpRequestCount" || arg.trim()) throw new MqlError("sum() takes no argument and applies to HttpRequestCount");
    return { metric, step, dims, stat: "sum" };
  }
  const q = Number(arg);
  if (metric !== "HttpRequestLatency" || !(q > 0 && q < 1)) throw new MqlError("percentile(q) needs 0 < q < 1 and applies to HttpRequestLatency");
  if (dims.statusClass) throw new MqlError("HttpRequestLatency has no statusClass dimension");
  return { metric, step, dims, stat: "percentile", q };
}

export class OciMonitoringMockSource implements MetricSource {
  readonly name = "oci-monitoring-mock";
  readonly description: string;
  readonly queryLanguage = "OCI Monitoring query language (MQL-style, mock)";
  private rows?: MetricRow[];

  constructor(private path: string) {
    this.description = `OCI Monitoring mock over ${basename(path)}, namespace "${NAMESPACE}"`;
  }

  private load(): MetricRow[] {
    this.rows ??= readMetricFile(this.path);
    return this.rows;
  }

  explain(q: MetricQuery): string[] {
    return toMql(q);
  }

  /** Runs one MQL string over [start, end): one value per interval, or null where a percentile has no data. */
  run(mql: string, start: Date, end: Date): { t: string; value: number | null }[] {
    const p = parseMql(mql);
    const base: MetricQuery = { service: p.dims.service!, tenantId: p.dims.tenantId, from: start, to: end, step: p.step };
    const rows = this.load().filter((r) => !p.dims.tenantId || r.tenant_id === p.dims.tenantId);
    if (p.stat === "percentile") {
      // per interval: merge the latency histograms, then take the quantile
      const ms = stepMs(p.step);
      const starts = stepStarts(base);
      const hist = starts.map(() => new Array(LATENCY_BOUNDS_MS.length + 1).fill(0) as number[]);
      for (const r of rows) {
        const t = Date.parse(r.t);
        if (r.service !== base.service || !starts.length || t < starts[0] || t >= end.getTime()) continue;
        r.latency.forEach((n, i) => { hist[Math.floor((t - starts[0]) / ms)][i] += n; });
      }
      return starts.map((t, i) => ({ t: new Date(t).toISOString(), value: histogramQuantile(p.q!, hist[i]) }));
    }
    const field = p.dims.statusClass ? (`status${p.dims.statusClass}` as "status2xx" | "status4xx" | "status5xx") : "requests";
    const points = pointsFromRows(rows.map((r) => ({ ...r, requests: r[field] })), base);
    return points.map((x) => ({ t: x.t, value: x.requests }));
  }

  async query(q: MetricQuery): Promise<MetricPoint[]> {
    const [total, e5, e4, p95] = toMql(q).map((s) => this.run(s, q.from, q.to));
    return total.map((x, i) => ({ t: x.t, requests: x.value ?? 0, errors5xx: e5[i].value ?? 0, errors4xx: e4[i].value ?? 0, p95LatencyMs: p95[i].value }));
  }

  async stats() {
    return rowStats(this.load());
  }
}
