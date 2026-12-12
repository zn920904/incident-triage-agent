// Log service: tenant validation, time windows, text matching, error grouping, PII masking and auditing.
// Tools and resources call this layer; it is the only code that touches a LogSource.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { maskDeep, maskText, type Redactions } from "./pii.js";
import { currentCaller } from "./shared/observability.js";
import { TENANT_ID, type Level, type LogRecord, type LogSource } from "./sources/types.js";

export interface Tenant { id: string; name: string; tier: string }

export class UnknownTenantError extends Error {
  constructor(id: string) {
    super(`Unknown tenant "${id}". Read logs://sources for the tenants this server knows.`);
  }
}

export class UnknownSourceError extends Error {
  constructor(name: string, known: string[]) {
    super(`Unknown log source "${name}". Known sources: ${known.join(", ")}.`);
  }
}

export interface Window { from: Date; to: Date }
export interface SearchParams {
  tenantId: string;
  text?: string;
  service?: string;
  level?: Level;
  minLevel?: Level;
  status?: number;
  errorCode?: string;
  window: Window;
  limit: number;
  source?: string; // a configured source name; the default source when absent
}

const MINUTE = 60_000;

// Query for docs-mcp's search_docs: service + error code or failing status. Otherwise service + plain words
// from the message (IDs and numbers dropped), plus "delayed latency" for slow successful requests.
const FILLER = new Set(["after", "before", "from", "with", "than", "that", "this", "still", "were"]);
function docsQuery(service: string, errorCode?: string, status?: number, message = "", latencyMs = 0): string {
  if (errorCode) return `${service} ${errorCode}`;
  if (status && status >= 400) return `${service} ${status}`;
  const words = maskText(message).split(/\s+/).map((w) => w.replace(/^[("']+|[)"'.,;:%]+$/g, ""))
    .filter((w, i, a) => w.length > 3 && /^[A-Za-z]+$/.test(w) && !FILLER.has(w.toLowerCase()) && a.indexOf(w) === i)
    .map((w) => w.toLowerCase());
  const slow = latencyMs >= 60_000 ? ["delayed", "latency"] : [];
  return [service, ...slow, ...words].slice(0, 4).join(" ");
}

// "last N minutes" or an explicit from/to; to defaults to now
export function resolveWindow(opts: { sinceMinutes?: number; from?: string; to?: string }, now = new Date()): Window {
  const to = opts.to ? new Date(opts.to) : now;
  const from = opts.from ? new Date(opts.from) : new Date(to.getTime() - (opts.sinceMinutes ?? 1440) * MINUTE);
  return { from, to };
}

export function loadTenants(path: string): Tenant[] {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Tenant[];
  return raw.filter((t) => t && typeof t.id === "string" && TENANT_ID.test(t.id));
}

export class LogService {
  private tenantIds: Set<string>;
  private bySource: Map<string, LogSource>;
  readonly defaultSource: string; // the first source given: LOG_SOURCE

  // One source, or several with the default first. Each call may pick a source by name.
  constructor(source: LogSource | LogSource[], readonly tenants: Tenant[], private auditFile?: string) {
    const list = Array.isArray(source) ? source : [source];
    if (!list.length) throw new Error("LogService needs at least one log source");
    this.bySource = new Map(list.map((x) => [x.name, x]));
    if (this.bySource.size !== list.length) throw new Error("log source names must be unique");
    this.defaultSource = list[0].name;
    this.tenantIds = new Set(tenants.map((t) => t.id));
  }

  sourceNames(): string[] {
    return [...this.bySource.keys()];
  }

  private pick(name?: string): LogSource {
    const s = this.bySource.get(name ?? this.defaultSource);
    if (!s) throw new UnknownSourceError(String(name), this.sourceNames());
    return s;
  }

  private requireTenant(id: string): void {
    if (!this.tenantIds.has(id)) throw new UnknownTenantError(id);
  }

  private audit(entry: Record<string, unknown>): void { // who asked what; never the log contents
    if (!this.auditFile) return;
    if (!existsSync(dirname(this.auditFile))) mkdirSync(dirname(this.auditFile), { recursive: true });
    // caller = the API key name over HTTP, "stdio" locally; never a value the model supplied
    appendFileSync(this.auditFile, JSON.stringify({ timestamp: new Date().toISOString(), caller: currentCaller(), ...entry }) + "\n");
  }

  private async emptyHint(source: LogSource, tenantId: string, w: Window): Promise<string | undefined> {
    const { newest } = await source.stats();
    if (newest && Date.parse(newest) < w.from.getTime()) {
      return `No logs in this window; the newest log in the source is ${newest}. Widen sinceMinutes or regenerate the sample logs.`;
    }
    return `No logs for ${tenantId} match these filters in this window.`;
  }

  async search(p: SearchParams) {
    this.requireTenant(p.tenantId);
    const source = this.pick(p.source);
    const q = { tenantId: p.tenantId, from: p.window.from, to: p.window.to, service: p.service, level: p.level, minLevel: p.minLevel, status: p.status, errorCode: p.errorCode };
    const rows = await source.query(q);
    const nativeQuery = source.explain?.(q);
    const needle = p.text?.trim().toLowerCase();
    const redactions: Redactions = {};
    const matched: LogRecord[] = [];
    for (const r of rows) {
      if (needle) {
        // match on masked text only, so a query cannot probe whether a given email or IP appears in the logs
        const hay = maskText([r.message, r.route, r.upstream, r.requestId].filter(Boolean).join(" ")).toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      matched.push(r);
    }
    const shown = matched.slice(0, p.limit).map((r) => maskDeep(r, redactions));
    // Mask the query too: an operator may paste an email or IP as search text
    this.audit({ tool: "search_logs", source: source.name, tenantId: p.tenantId, filters: { text: p.text ? maskText(p.text) : undefined, service: p.service, level: p.level, minLevel: p.minLevel, status: p.status, errorCode: p.errorCode }, window: p.window, matched: matched.length, returned: shown.length, redactions });
    return {
      tenantId: p.tenantId,
      source: source.name,
      // what the backend ran, masked like everything else (errorCode is free text); the text filter is applied after it
      ...(nativeQuery ? { nativeQuery: maskText(nativeQuery) } : {}),
      window: { from: p.window.from.toISOString(), to: p.window.to.toISOString() },
      total: matched.length,
      returned: shown.length,
      redactions, // how many values of each PII kind were replaced in this response
      records: shown,
      ...(matched.length ? {} : { hint: await this.emptyHint(source, p.tenantId, p.window) }),
    };
  }

  // Errors = level warn/error or HTTP status >= 400, grouped by service + status + error code
  async errorSummary(tenantId: string, window: Window, service?: string, tool = "get_error_summary", sourceName?: string) {
    this.requireTenant(tenantId);
    const source = this.pick(sourceName);
    const q = { tenantId, from: window.from, to: window.to, service };
    const rows = await source.query(q);
    const errors = rows.filter((r) => r.level === "error" || r.level === "warn" || (r.status ?? 0) >= 400);
    const groups = new Map<string, { service: string; status?: number; errorCode?: string; level: Level; count: number; firstSeen: string; lastSeen: string; routes: Map<string, number>; sample: LogRecord; requestIds: string[] }>();
    for (const r of errors) { // rows are newest first, so the first row seen is the latest
      const key = `${r.service}|${r.status ?? ""}|${r.errorCode ?? ""}|${r.status ? "" : r.level}`;
      const g = groups.get(key) ?? { service: r.service, status: r.status, errorCode: r.errorCode, level: r.level, count: 0, firstSeen: r.timestamp, lastSeen: r.timestamp, routes: new Map(), sample: r, requestIds: [] as string[] };
      g.count++;
      g.firstSeen = r.timestamp;
      if (r.route) g.routes.set(r.route, (g.routes.get(r.route) ?? 0) + 1);
      if (r.requestId && g.requestIds.length < 3) g.requestIds.push(r.requestId);
      groups.set(key, g);
    }
    const redactions: Redactions = {};
    const list = [...groups.values()].sort((a, b) => b.count - a.count).map((g) => ({
      service: g.service,
      ...(g.status ? { status: g.status } : {}),
      ...(g.errorCode ? { errorCode: g.errorCode } : {}),
      level: g.level,
      count: g.count,
      firstSeen: g.firstSeen,
      lastSeen: g.lastSeen,
      // Computed here so the model does not subtract timestamps itself (it gets this wrong)
      lastSeenMinutesAgo: Math.max(0, Math.round((Date.now() - Date.parse(g.lastSeen)) / 60_000)),
      topRoutes: [...g.routes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([route, count]) => ({ route, count })),
      sampleMessage: maskText(g.sample.message, redactions),
      sampleRequestIds: g.requestIds,
      docsQuery: docsQuery(g.service, g.errorCode, g.status, g.sample.message, g.sample.latencyMs), // ready-made query for search_docs
    }));
    this.audit({ tool, source: source.name, tenantId, filters: { service }, window, groups: list.length, redactions });
    const t = this.tenants.find((x) => x.id === tenantId);
    const nativeQuery = source.explain?.(q);
    return {
      tenantId,
      source: source.name,
      ...(nativeQuery ? { nativeQuery: maskText(nativeQuery) } : {}),
      tier: t?.tier, // support tier drives escalation in the runbooks; tools return it so the agent need not read a resource
      window: { from: window.from.toISOString(), to: window.to.toISOString() },
      totalRecords: rows.length,
      errorRecords: errors.length,
      errorRate: rows.length ? Math.round((errors.length / rows.length) * 1000) / 10 : 0, // percent, one decimal
      redactions,
      groups: list,
      ...(rows.length ? {} : { hint: await this.emptyHint(source, tenantId, window) }),
    };
  }

  // All tenants in one call, ranked by error rate, plus failures seen in more than one tenant.
  // A failure shared across tenants points to the platform; one tenant alone points to that tenant's setup.
  async tenantRisk(window: Window, service?: string, sourceName?: string) {
    const source = this.pick(sourceName);
    const s = await source.stats();
    const shared = new Map<string, { service: string; status?: number; errorCode?: string; tenants: Set<string>; count: number }>();
    const tenants = [];
    for (const t of this.tenants) {
      const rows = await source.query({ tenantId: t.id, from: window.from, to: window.to, service });
      const errors = rows.filter((r) => r.level === "error" || r.level === "warn" || (r.status ?? 0) >= 400);
      const groups = new Map<string, { service: string; status?: number; errorCode?: string; count: number }>();
      for (const r of errors) {
        const key = `${r.service}|${r.status ?? ""}|${r.errorCode ?? ""}`;
        const g = groups.get(key) ?? { service: r.service, status: r.status, errorCode: r.errorCode, count: 0 };
        g.count++;
        groups.set(key, g);
        const sh = shared.get(key) ?? { service: r.service, status: r.status, errorCode: r.errorCode, tenants: new Set<string>(), count: 0 };
        sh.tenants.add(t.id);
        sh.count++;
        shared.set(key, sh);
      }
      const top = [...groups.values()].sort((a, b) => b.count - a.count)[0];
      tenants.push({
        tenantId: t.id,
        tier: t.tier,
        totalRecords: rows.length,
        errorRecords: errors.length,
        errorRate: rows.length ? Math.round((errors.length / rows.length) * 1000) / 10 : 0, // percent, one decimal
        serverErrors: errors.filter((r) => (r.status ?? 0) >= 500).length,
        ...(top ? { topError: { service: top.service, ...(top.status ? { status: top.status } : {}), ...(top.errorCode ? { errorCode: top.errorCode } : {}), count: top.count } } : {}),
        // rows are newest first, so errors[0] is the latest error
        ...(errors.length ? { lastErrorMinutesAgo: Math.max(0, Math.round((Date.now() - Date.parse(errors[0].timestamp)) / 60_000)) } : {}),
      });
    }
    tenants.sort((a, b) => b.errorRate - a.errorRate || b.errorRecords - a.errorRecords || a.tenantId.localeCompare(b.tenantId));
    const sharedFailures = [...shared.values()]
      .filter((g) => g.tenants.size > 1)
      .sort((a, b) => b.tenants.size - a.tenants.size || b.count - a.count)
      .map((g) => ({ service: g.service, ...(g.status ? { status: g.status } : {}), ...(g.errorCode ? { errorCode: g.errorCode } : {}), tenants: [...g.tenants].sort(), count: g.count }));
    this.audit({ tool: "get_tenant_risk", source: source.name, filters: { service }, window, tenants: tenants.length }); // counts only, no log contents
    const anyRows = tenants.some((t) => t.totalRecords > 0);
    return {
      source: source.name,
      as_of: s.newest ?? null, // newest record in the log source: the figures are no fresher than this
      snapshot_at: new Date().toISOString(),
      window: { from: window.from.toISOString(), to: window.to.toISOString() },
      ranking: "error rate: warn/error records or HTTP status >= 400, as a percent of all records in the window",
      tenants,
      sharedFailures, // same service + status + error code in two or more tenants
      ...(anyRows ? {} : { hint: s.newest ? `No logs in this window; the newest log in the source is ${s.newest}. Widen sinceMinutes or regenerate the sample logs.` : "The log source is empty." }),
    };
  }

  // Every configured source, default first. A source that cannot answer (Elasticsearch stopped) is listed
  // with its error instead of failing the whole resource.
  async sources() {
    const list = [];
    for (const src of this.bySource.values()) {
      const base = { name: src.name, default: src.name === this.defaultSource, description: src.description, ...(src.queryLanguage ? { queryLanguage: src.queryLanguage } : {}) };
      try {
        const st = await src.stats();
        list.push({ ...base, available: true, records: st.records, oldest: st.oldest, newest: st.newest, tenantsWithLogs: st.tenants });
      } catch (err) {
        list.push({ ...base, available: false, error: (err as Error).message });
      }
    }
    const def = list[0] as { tenantsWithLogs?: string[]; records?: number; oldest?: string; newest?: string };
    return {
      sources: list,
      howToChoose: `Every log tool takes an optional "source". Without it, ${this.defaultSource} is used.`,
      tenants: this.tenants.map((t) => ({ ...t, hasLogs: def.tenantsWithLogs?.includes(t.id) ?? false })),
      records: def.records,
      oldest: def.oldest,
      newest: def.newest,
      masking: "Emails, IP addresses, bearer tokens/JWTs, API keys and card numbers are replaced with [EMAIL], [IP], [TOKEN], [API_KEY], [CARD] before any output.",
    };
  }
}

