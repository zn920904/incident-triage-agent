// Elasticsearch log source. Same contract as the JSONL adapter: one tenant per query, newest first.
// Tenant isolation is enforced twice: every query carries a tenant_id filter built here (never by the caller),
// and every hit is checked again before it is returned.
// Uses Node's fetch and the REST API directly: no client library, and the request bodies are easy to test.
import { LEVELS, LogSourceUnavailableError, TENANT_ID, TenantRequiredError, isLogRecord, levelRank, type LogQuery, type LogRecord, type LogSource } from "./types.js";
import { logger } from "../runtime.js";

export interface ElkOptions {
  url: string; // e.g. http://127.0.0.1:9200, no credentials in it
  index: string; // e.g. app-logs
  username: string; // a read-only user, not the elastic superuser
  password: string;
  timeoutMs?: number;
}

// Elasticsearch's default index.max_result_window. A query that would need more is refused, not truncated:
// silently dropping records would make every count in the summaries wrong.
export const MAX_RECORDS = 10_000;

type Clause = Record<string, unknown>;

// The query body for one LogQuery. Exported so tests can check exactly what is sent.
export function buildQuery(q: LogQuery): Clause {
  const filter: Clause[] = [{ term: { tenant_id: q.tenantId } }];
  if (q.from || q.to) {
    filter.push({ range: { timestamp: { ...(q.from ? { gte: q.from.toISOString() } : {}), ...(q.to ? { lte: q.to.toISOString() } : {}) } } });
  }
  if (q.service) filter.push({ term: { service: q.service.toLowerCase() } });
  if (q.level) filter.push({ term: { level: q.level } });
  if (q.minLevel) filter.push({ terms: { level: LEVELS.filter((l) => levelRank(l) >= levelRank(q.minLevel!)) } });
  if (q.status !== undefined) filter.push({ term: { status: q.status } });
  if (q.errorCode) filter.push({ term: { errorCode: { value: q.errorCode, case_insensitive: true } } });
  if (q.requestId) filter.push({ term: { requestId: q.requestId } });
  return {
    size: MAX_RECORDS,
    track_total_hits: MAX_RECORDS + 1, // enough to tell "exactly 10,000" from "more than 10,000"
    sort: [{ timestamp: { order: "desc" } }],
    query: { bool: { filter } }, // filter context: no scoring, cacheable
  };
}

export class ElkLogSource implements LogSource {
  readonly name = "elasticsearch";
  readonly description: string;
  readonly queryLanguage = "Elasticsearch query DSL";
  private auth: string;
  private base: string;

  constructor(private opts: ElkOptions) {
    this.base = opts.url.replace(/\/+$/, "");
    this.auth = "Basic " + Buffer.from(`${opts.username}:${opts.password}`).toString("base64");
    this.description = `Elasticsearch index ${opts.index} at ${this.base} (user ${opts.username})`;
  }

  // One request. Failures become LogSourceUnavailableError with a message that names the fix.
  private async post(path: string, body: unknown): Promise<any> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        method: "POST",
        headers: { authorization: this.auth, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
      });
    } catch (err) {
      const timedOut = (err as Error).name === "TimeoutError";
      throw new LogSourceUnavailableError(timedOut
        ? `Elasticsearch at ${this.base} did not answer in time. Check it with "docker compose ps" in the repo root.`
        : `Elasticsearch is not reachable at ${this.base}. Start it with "docker compose up -d" in the repo root, or set LOG_SOURCE=jsonl.`);
    }
    const data: any = await res.json().catch(() => ({}));
    if (res.ok) return data;
    const type = String(data?.error?.type ?? ""); // the error type only: ES messages can echo request details
    if (res.status === 401) throw new LogSourceUnavailableError(`Elasticsearch rejected the credentials for user ${this.opts.username}. Check ES_USERNAME and ES_PASSWORD in servers/log-mcp/.env.`);
    if (res.status === 403) throw new LogSourceUnavailableError(`User ${this.opts.username} may not read index ${this.opts.index}. Run the seed script again to recreate its role.`);
    if (type === "index_not_found_exception") throw new LogSourceUnavailableError(`Index ${this.opts.index} does not exist. Load the logs with the seed script (scripts/seed-elk.mjs).`);
    logger.error("elasticsearch_error", { status: res.status, type });
    throw new LogSourceUnavailableError(`Elasticsearch returned HTTP ${res.status}${type ? ` (${type})` : ""}.`);
  }

  explain(q: LogQuery): string {
    return JSON.stringify(buildQuery(q).query); // the filter only; size and sort are fixed
  }

  async query(q: LogQuery): Promise<LogRecord[]> {
    if (!q?.tenantId || !TENANT_ID.test(q.tenantId)) throw new TenantRequiredError(); // isolation guard
    const data = await this.post(`/${encodeURIComponent(this.opts.index)}/_search`, buildQuery(q));
    const total = Number(data?.hits?.total?.value ?? 0);
    if (total > MAX_RECORDS) {
      throw new LogSourceUnavailableError(`More than ${MAX_RECORDS.toLocaleString("en-US")} log records match. Narrow the time window or add a service filter.`);
    }
    const out: LogRecord[] = [];
    let dropped = 0;
    for (const hit of data?.hits?.hits ?? []) {
      const r = hit?._source;
      // second isolation check: a hit for another tenant (a wrong mapping, a bad alias) is dropped, never returned
      if (!isLogRecord(r) || r.tenant_id !== q.tenantId) { dropped++; continue; }
      out.push(r);
    }
    if (dropped) logger.warn("log_source_warning", { detail: `dropped ${dropped} Elasticsearch hits that failed the record or tenant check` });
    return out;
  }

  async stats() {
    const data = await this.post(`/${encodeURIComponent(this.opts.index)}/_search`, {
      size: 0,
      track_total_hits: true,
      aggs: {
        tenants: { terms: { field: "tenant_id", size: 1000 } },
        oldest: { min: { field: "timestamp" } },
        newest: { max: { field: "timestamp" } },
      },
    });
    const iso = (a: any) => (a?.value == null ? undefined : new Date(a.value).toISOString());
    return {
      records: Number(data?.hits?.total?.value ?? 0),
      tenants: (data?.aggregations?.tenants?.buckets ?? []).map((b: any) => String(b.key)).sort(),
      oldest: iso(data?.aggregations?.oldest),
      newest: iso(data?.aggregations?.newest),
    };
  }
}
