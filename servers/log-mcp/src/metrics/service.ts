// Metrics service: validates the tenant and service, picks the step, runs the query on one source and summarizes
// the series (totals, the worst step for 5xx rate and for p95 latency). The only code that touches a MetricSource.
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { currentCaller } from "../shared/observability.js";
import { UnknownSourceError, UnknownTenantError, type Window } from "../logs.js";
import { autoStep, type MetricPoint, type MetricSource, type Step } from "./types.js";

export class UnknownServiceError extends Error {}

const pct = (part: number, whole: number) => (whole ? Math.round((1000 * part) / whole) / 10 : 0);

export class MetricsService {
  private bySource: Map<string, MetricSource>;
  readonly defaultSource: string;

  constructor(sources: MetricSource[], private tenantIds: Set<string>, private auditFile?: string) {
    if (!sources.length) throw new Error("MetricsService needs at least one metric source");
    this.bySource = new Map(sources.map((s) => [s.name, s]));
    if (this.bySource.size !== sources.length) throw new Error("metric source names must be unique");
    this.defaultSource = sources[0].name;
  }

  sourceNames(): string[] {
    return [...this.bySource.keys()];
  }

  private pick(name?: string): MetricSource {
    const s = this.bySource.get(name ?? this.defaultSource);
    if (!s) throw new UnknownSourceError(String(name), this.sourceNames());
    return s;
  }

  private audit(entry: Record<string, unknown>): void { // who asked what; metrics hold no personal data
    if (!this.auditFile) return;
    if (!existsSync(dirname(this.auditFile))) mkdirSync(dirname(this.auditFile), { recursive: true });
    appendFileSync(this.auditFile, JSON.stringify({ timestamp: new Date().toISOString(), caller: currentCaller(), ...entry }) + "\n");
  }

  /** Raw points for one series, after the same tenant and service checks as serviceMetrics. */
  async series(p: { service: string; tenantId?: string; window: Window; step: Step; source?: string }) {
    if (p.tenantId && !this.tenantIds.has(p.tenantId)) throw new UnknownTenantError(p.tenantId);
    const source = this.pick(p.source);
    const stats = await source.stats();
    if (!stats.services.includes(p.service)) {
      throw new UnknownServiceError(`No metrics for service "${p.service}". Services with metrics: ${stats.services.join(", ")}.`);
    }
    const q = { service: p.service, tenantId: p.tenantId, from: p.window.from, to: p.window.to, step: p.step };
    return { source: source.name, points: await source.query(q), nativeQuery: source.explain?.(q) };
  }

  async serviceMetrics(p: { service: string; tenantId?: string; window: Window; step?: Step; source?: string }) {
    if (p.tenantId && !this.tenantIds.has(p.tenantId)) throw new UnknownTenantError(p.tenantId);
    const source = this.pick(p.source);
    const stats = await source.stats();
    if (!stats.services.includes(p.service)) {
      throw new UnknownServiceError(`No metrics for service "${p.service}". Services with metrics: ${stats.services.join(", ")}.`);
    }
    const step = p.step ?? autoStep(p.window.from, p.window.to);
    const q = { service: p.service, tenantId: p.tenantId, from: p.window.from, to: p.window.to, step };
    const points = await source.query(q);
    const nativeQuery = source.explain?.(q);
    const sum = (k: "requests" | "errors5xx" | "errors4xx") => points.reduce((n, x) => n + x[k], 0);
    const requests = sum("requests");
    const errors5xx = sum("errors5xx");
    const withTraffic = points.filter((x) => x.requests > 0);
    const worst = (score: (x: MetricPoint) => number) => withTraffic.reduce<MetricPoint | undefined>((best, x) => (!best || score(x) > score(best) ? x : best), undefined);
    const worstRate = worst((x) => x.errors5xx / x.requests);
    const worstLatency = worst((x) => x.p95LatencyMs ?? 0);
    const p95s = withTraffic.map((x) => x.p95LatencyMs!).sort((a, b) => a - b);
    this.audit({ tool: "get_service_metrics", source: source.name, ...(p.tenantId ? { tenantId: p.tenantId } : {}), filters: { service: p.service, step }, window: p.window, points: points.length });
    return {
      service: p.service,
      tenant: p.tenantId ?? "all tenants",
      source: source.name,
      ...(nativeQuery ? { nativeQuery } : {}),
      window: { from: points[0]?.t ?? p.window.from.toISOString(), to: p.window.to.toISOString() },
      step,
      totals: { requests, errors5xx, errors4xx: sum("errors4xx"), errorRate5xx: pct(errors5xx, requests) },
      ...(worstRate && worstRate.errors5xx > 0 ? { worst5xxStep: { t: worstRate.t, errorRate5xx: pct(worstRate.errors5xx, worstRate.requests), errors5xx: worstRate.errors5xx, requests: worstRate.requests } } : {}),
      ...(worstLatency ? { worstLatencyStep: { t: worstLatency.t, p95LatencyMs: worstLatency.p95LatencyMs } } : {}),
      ...(p95s.length ? { medianStepP95LatencyMs: p95s[Math.floor((p95s.length - 1) / 2)] } : {}),
      points: points.map((x) => (x.requests ? { ...x, errorRate5xx: pct(x.errors5xx, x.requests) } : { t: x.t, requests: 0 })),
      ...(requests === 0 ? { hint: stats.newest && Date.parse(stats.newest) < p.window.from.getTime() ? `No metrics in this window; the newest bucket is ${stats.newest}.` : "No requests for this service in this window." } : {}),
    };
  }

  async describe() {
    const out = [];
    for (const [name, s] of this.bySource) {
      try {
        const st = await s.stats();
        out.push({ name, default: name === this.defaultSource, description: s.description, ...(s.queryLanguage ? { queryLanguage: s.queryLanguage } : {}), buckets: st.rows, services: st.services, oldest: st.oldest, newest: st.newest });
      } catch (err) {
        out.push({ name, default: name === this.defaultSource, description: s.description, unavailable: (err as Error).message });
      }
    }
    return out;
  }
}
