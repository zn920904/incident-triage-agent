// Metrics from the generated JSONL file (one MetricRow per line), loaded once at first use.
// If the file is missing the server still starts; each query then says how to create it.
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { logger } from "../runtime.js";
import {
  LATENCY_BOUNDS_MS, MetricSourceUnavailableError, histogramQuantile, isMetricRow, stepMs, stepStarts,
  type MetricPoint, type MetricQuery, type MetricRow, type MetricSource,
} from "./types.js";

export function readMetricFile(path: string): MetricRow[] {
  if (!existsSync(path)) throw new MetricSourceUnavailableError(`No metrics file (${basename(path)}). Run "npm run generate" in servers/log-mcp to create it.`);
  const out: MetricRow[] = [];
  let skipped = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let v: unknown;
    try { v = JSON.parse(line); } catch { skipped++; continue; }
    if (isMetricRow(v)) out.push(v); else skipped++;
  }
  if (skipped) logger.warn("metric_source_warning", { detail: `skipped ${skipped} malformed metric lines in ${basename(path)}` });
  return out;
}

/** Sums the rows that match q into one point per step. Shared by every backend that holds rows locally. */
export function pointsFromRows(rows: MetricRow[], q: MetricQuery): MetricPoint[] {
  const ms = stepMs(q.step);
  const starts = stepStarts(q);
  if (!starts.length) return [];
  const first = starts[0];
  const end = q.to.getTime();
  const acc = starts.map(() => ({ requests: 0, errors5xx: 0, errors4xx: 0, latency: new Array(LATENCY_BOUNDS_MS.length + 1).fill(0) as number[] }));
  for (const r of rows) {
    if (r.service !== q.service || (q.tenantId && r.tenant_id !== q.tenantId)) continue;
    const t = Date.parse(r.t);
    if (t < first || t >= end) continue;
    const a = acc[Math.floor((t - first) / ms)];
    a.requests += r.requests;
    a.errors5xx += r.status5xx;
    a.errors4xx += r.status4xx;
    r.latency.forEach((n, i) => { a.latency[i] += n; });
  }
  return starts.map((t, i) => ({
    t: new Date(t).toISOString(),
    requests: acc[i].requests,
    errors5xx: acc[i].errors5xx,
    errors4xx: acc[i].errors4xx,
    p95LatencyMs: histogramQuantile(0.95, acc[i].latency),
  }));
}

export function rowStats(rows: MetricRow[]) {
  const times = rows.map((r) => r.t).sort();
  return {
    rows: rows.length,
    services: [...new Set(rows.map((r) => r.service))].sort(),
    tenants: [...new Set(rows.map((r) => r.tenant_id))].sort(),
    oldest: times[0],
    newest: times[times.length - 1],
  };
}

export class FileMetricSource implements MetricSource {
  readonly name = "metrics-file";
  readonly description: string;
  private rows?: MetricRow[];

  constructor(private path: string) {
    this.description = `Local metrics file (${basename(path)})`; // file name only: the full path would show the local user name
  }

  private load(): MetricRow[] {
    this.rows ??= readMetricFile(this.path);
    return this.rows;
  }

  async query(q: MetricQuery): Promise<MetricPoint[]> {
    return pointsFromRows(this.load(), q);
  }

  async stats() {
    return rowStats(this.load());
  }
}
