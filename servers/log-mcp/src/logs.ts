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

  constructor(private source: LogSource, readonly tenants: Tenant[], private auditFile?: string) {
    this.tenantIds = new Set(tenants.map((t) => t.id));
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

  private async emptyHint(tenantId: string, w: Window): Promise<string | undefined> {
    const { newest } = await this.source.stats();
    if (newest && Date.parse(newest) < w.from.getTime()) {
      return `No logs in this window; the newest log in the source is ${newest}. Widen sinceMinutes or regenerate the sample logs.`;
    }
    return `No logs for ${tenantId} match these filters in this window.`;
  }

  async search(p: SearchParams) {
    this.requireTenant(p.tenantId);
    const rows = await this.source.query({ tenantId: p.tenantId, from: p.window.from, to: p.window.to, service: p.service, level: p.level, minLevel: p.minLevel, status: p.status, errorCode: p.errorCode });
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
    this.audit({ tool: "search_logs", tenantId: p.tenantId, filters: { text: p.text ? maskText(p.text) : undefined, service: p.service, level: p.level, minLevel: p.minLevel, status: p.status, errorCode: p.errorCode }, window: p.window, matched: matched.length, returned: shown.length, redactions });
    return {
      tenantId: p.tenantId,
      window: { from: p.window.from.toISOString(), to: p.window.to.toISOString() },
      total: matched.length,
      returned: shown.length,
      redactions, // how many values of each PII kind were replaced in this response
      records: shown,
      ...(matched.length ? {} : { hint: await this.emptyHint(p.tenantId, p.window) }),
    };
  }

  // Errors = level warn/error or HTTP status >= 400, grouped by service + status + error code
  async errorSummary(tenantId: string, window: Window, service?: string, tool = "get_error_summary") {
    this.requireTenant(tenantId);
    const rows = await this.source.query({ tenantId, from: window.from, to: window.to, service });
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
    this.audit({ tool, tenantId, filters: { service }, window, groups: list.length, redactions });
    const t = this.tenants.find((x) => x.id === tenantId);
    return {
      tenantId,
      tier: t?.tier, // support tier drives escalation in the runbooks; tools return it so the agent need not read a resource
      window: { from: window.from.toISOString(), to: window.to.toISOString() },
      totalRecords: rows.length,
      errorRecords: errors.length,
      errorRate: rows.length ? Math.round((errors.length / rows.length) * 1000) / 10 : 0, // percent, one decimal
      redactions,
      groups: list,
      ...(rows.length ? {} : { hint: await this.emptyHint(tenantId, window) }),
    };
  }

  async sources() {
    const s = await this.source.stats();
    return {
      sources: [{ name: this.source.name, description: this.source.description, active: true }],
      tenants: this.tenants.map((t) => ({ ...t, hasLogs: s.tenants.includes(t.id) })),
      records: s.records,
      oldest: s.oldest,
      newest: s.newest,
      masking: "Emails, IP addresses, bearer tokens/JWTs, API keys and card numbers are replaced with [EMAIL], [IP], [TOKEN], [API_KEY], [CARD] before any output.",
    };
  }
}

