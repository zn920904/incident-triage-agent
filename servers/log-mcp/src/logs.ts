// Log service: tenant validation, time windows, text matching, error grouping, PII masking and auditing.
// Tools and resources call this layer; it is the only code that touches a LogSource.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { maskDeep, maskText, type Redactions } from "./shared/pii.js";
import { currentCaller } from "./shared/observability.js";
import { REQUEST_ID, TENANT_ID, type Level, type LogRecord, type LogSource } from "./sources/types.js";
import { classifyGroup, isPlatformHost, sharedScope, sideFor, type GroupFacts } from "./classify.js";
import type { DeployHistory } from "./deploys.js";
import { fingerprint, keyFrames, owner, parseStack } from "./stack.js";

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
const LOOKBACK_MS = 7 * 24 * 60 * MINUTE; // how far back classify looks for when a failure began (the data cap)
const MAX_TIMELINE = 100; // records in one request's timeline
const isError = (r: LogRecord) => r.level === "error" || r.level === "warn" || (r.status ?? 0) >= 400;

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
    const groups = new Map<string, { service: string; status?: number; errorCode?: string; level: Level; count: number; firstSeen: string; lastSeen: string; routes: Map<string, number>; upstreams: Map<string, number>; sample: LogRecord; requestIds: string[] }>();
    for (const r of errors) { // rows are newest first, so the first row seen is the latest
      const key = `${r.service}|${r.status ?? ""}|${r.errorCode ?? ""}|${r.status ? "" : r.level}`;
      const g = groups.get(key) ?? { service: r.service, status: r.status, errorCode: r.errorCode, level: r.level, count: 0, firstSeen: r.timestamp, lastSeen: r.timestamp, routes: new Map(), upstreams: new Map(), sample: r, requestIds: [] as string[] };
      g.count++;
      g.firstSeen = r.timestamp;
      if (r.route) g.routes.set(r.route, (g.routes.get(r.route) ?? 0) + 1);
      if (r.upstream) g.upstreams.set(r.upstream, (g.upstreams.get(r.upstream) ?? 0) + 1);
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
      // where the failing calls went; outside: a host that is not part of the platform (a customer endpoint, a provider)
      ...(g.upstreams.size ? { upstreams: [...g.upstreams.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([host, count]) => ({ host, outside: !isPlatformHost(host), count })) } : {}),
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
    const shared = new Map<string, { service: string; status?: number; errorCode?: string; perTenant: Map<string, { count: number; upstreams: Set<string> }>; count: number }>();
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
        const sh = shared.get(key) ?? { service: r.service, status: r.status, errorCode: r.errorCode, perTenant: new Map(), count: 0 };
        const pt = sh.perTenant.get(t.id) ?? { count: 0, upstreams: new Set<string>() };
        pt.count++;
        if (r.upstream) pt.upstreams.add(r.upstream);
        sh.perTenant.set(t.id, pt);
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
    // the same rule as the scripted host: enough failures in each tenant, and not each against its own outside host
    const sharedFailures = [];
    const notShared = [];
    for (const g of shared.values()) {
      if (g.perTenant.size < 2) continue;
      const per = [...g.perTenant.entries()].map(([tenantId, v]) => ({ tenantId, count: v.count, upstreams: [...v.upstreams] }));
      const verdict = sharedScope(per, Math.max(...per.map((p) => p.count)));
      const sig = { service: g.service, ...(g.status ? { status: g.status } : {}), ...(g.errorCode ? { errorCode: g.errorCode } : {}) };
      if (verdict.shared) {
        sharedFailures.push({ ...sig, tenants: verdict.tenants, count: g.count, ...(verdict.stray.length ? { alsoSeenIn: verdict.stray } : {}) });
      } else {
        notShared.push({ ...sig, tenants: per.map((p) => ({ tenantId: p.tenantId, count: p.count })).sort((a, b) => b.count - a.count),
          reason: verdict.independent ? "each tenant fails against its own outside host: separate customer problems" : `only one tenant has ${Math.ceil(verdict.threshold)} or more; the others have a few matching errors` });
      }
    }
    sharedFailures.sort((a, b) => b.tenants.length - a.tenants.length || b.count - a.count);
    this.audit({ tool: "get_tenant_risk", source: source.name, filters: { service }, window, tenants: tenants.length }); // counts only, no log contents
    const anyRows = tenants.some((t) => t.totalRecords > 0);
    return {
      source: source.name,
      as_of: s.newest ?? null, // newest record in the log source: the figures are no fresher than this
      snapshot_at: new Date().toISOString(),
      window: { from: window.from.toISOString(), to: window.to.toISOString() },
      ranking: "error rate: warn/error records or HTTP status >= 400, as a percent of all records in the window",
      tenants,
      sharedFailures, // same service + status + error code in two or more tenants, each with enough failures
      ...(notShared.length ? { notShared } : {}), // the same error in several tenants that does not point to the platform, and why
      ...(anyRows ? {} : { hint: s.newest ? `No logs in this window; the newest log in the source is ${s.newest}. Widen sinceMinutes or regenerate the sample logs.` : "The log source is empty." }),
    };
  }

  // One request across services, oldest first. Scoped to one tenant: a request ID from another tenant finds
  // nothing, with the same answer as an ID that does not exist, so the tool cannot test where an ID belongs.
  async correlate(tenantId: string, requestId: string, window: Window, sourceName?: string) {
    this.requireTenant(tenantId);
    if (!REQUEST_ID.test(requestId)) throw new Error("invalid request ID"); // the tool schema rejects these first
    const source = this.pick(sourceName);
    const q = { tenantId, requestId, from: window.from, to: window.to };
    const rows = (await source.query(q)).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const shown = rows.slice(0, MAX_TIMELINE);
    const redactions: Redactions = {};
    const t0 = shown.length ? Date.parse(shown[0].timestamp) : 0;
    const timeline = shown.map((r) => ({
      timestamp: r.timestamp,
      offsetMs: Date.parse(r.timestamp) - t0, // from the first record of this request
      service: r.service,
      level: r.level,
      ...(r.route ? { route: `${r.method ?? ""} ${r.route}`.trim() } : {}),
      ...(r.status !== undefined ? { status: r.status } : {}),
      ...(r.errorCode ? { errorCode: r.errorCode } : {}),
      ...(r.latencyMs !== undefined ? { latencyMs: r.latencyMs } : {}),
      ...(r.upstream ? { upstream: r.upstream } : {}),
      message: maskText(r.message, redactions),
    }));
    const failing = timeline.find((r) => r.level === "error" || r.level === "warn" || (r.status ?? 0) >= 400);
    const outcome = !rows.length ? "not_found"
      : rows.some((r) => r.level === "error" || (r.status ?? 0) >= 500) ? "failed"
      : rows.some(isError) ? "degraded" : "succeeded";
    const nativeQuery = source.explain?.(q);
    this.audit({ tool: "correlate_request", source: source.name, tenantId, filters: { requestId }, window, records: rows.length, redactions });
    return {
      tenantId,
      requestId,
      source: source.name,
      ...(nativeQuery ? { nativeQuery: maskText(nativeQuery) } : {}),
      window: { from: window.from.toISOString(), to: window.to.toISOString() },
      outcome,
      records: rows.length,
      ...(rows.length > MAX_TIMELINE ? { truncated: `showing the first ${MAX_TIMELINE} of ${rows.length} records` } : {}),
      path: timeline.map((r) => r.service).filter((sv, i, a) => sv !== a[i - 1]).join(" → "),
      ...(rows.length ? { durationMs: Date.parse(rows[rows.length - 1].timestamp) - t0 } : {}),
      ...(failing ? { failingHop: { service: failing.service, offsetMs: failing.offsetMs, ...(failing.status !== undefined ? { status: failing.status } : {}), ...(failing.errorCode ? { errorCode: failing.errorCode } : {}) } } : {}),
      redactions,
      timeline,
      ...(rows.length ? {} : { hint: `No records for this request ID in ${tenantId} in this window. Check the ID, or widen the window (up to 7 days). Only ${tenantId}'s logs are searched.` }),
    };
  }

  // Error groups with a failure category, the rule that matched, where the problem more likely sits, and a deploy
  // lead. When a failure began is looked up over the whole 7-day lookback, not just the window: with a short window
  // the first error in the window is just the window's start, which would hide a deploy made before it.
  async classify(tenantId: string, window: Window, service: string | undefined, deploys: DeployHistory, sourceName?: string, now = new Date()) {
    this.requireTenant(tenantId);
    const source = this.pick(sourceName);
    const rows = (await source.query({ tenantId, from: window.from, to: window.to, service })).filter(isError);
    const groups = new Map<string, { facts: GroupFacts; count: number; first: string; last: string }>();
    for (const r of rows) { // newest first
      const key = `${r.service}|${r.status ?? ""}|${r.errorCode ?? ""}|${r.status ? "" : r.level}`;
      const g = groups.get(key) ?? { facts: { service: r.service, status: r.status, errorCode: r.errorCode, level: r.level, upstreams: [], messages: [] }, count: 0, first: r.timestamp, last: r.timestamp };
      g.count++;
      g.first = r.timestamp;
      if (r.upstream && !g.facts.upstreams.includes(r.upstream)) g.facts.upstreams.push(r.upstream);
      if (r.latencyMs !== undefined) g.facts.maxLatencyMs = Math.max(g.facts.maxLatencyMs ?? 0, r.latencyMs);
      if (g.facts.messages.length < 5) g.facts.messages.push(r.message);
      groups.set(key, g);
    }
    const lookbackFrom = new Date(Math.max(now.getTime() - LOOKBACK_MS, 0));
    const out = [];
    for (const g of [...groups.values()].sort((a, b) => b.count - a.count)) {
      const f = g.facts;
      // when did this failure really begin? same tenant, service, status and error code, over the full lookback
      const earlier = await source.query({ tenantId, service: f.service, status: f.status, errorCode: f.errorCode, from: lookbackFrom, to: window.to });
      const same = earlier.filter((r) => isError(r) && (f.status !== undefined || (r.status === undefined && r.level === f.level)));
      const startedAt = same.length ? same[same.length - 1].timestamp : g.first;
      const startedBeforeWindow = Date.parse(startedAt) < window.from.getTime();
      const atLookbackEdge = Date.parse(startedAt) - lookbackFrom.getTime() < 60 * MINUTE;
      const lead = deploys.leadFor(f.service, new Date(startedAt));
      const c = classifyGroup(f);
      const side = sideFor(f, c, lead);
      out.push({
        service: f.service,
        ...(f.status !== undefined ? { status: f.status } : {}),
        ...(f.errorCode ? { errorCode: f.errorCode } : {}),
        level: f.level,
        count: g.count,
        category: c.category,
        evidence: c.evidence,
        likelySide: side.likelySide,
        sideReason: side.sideReason,
        firstSeenInWindow: g.first,
        lastSeen: g.last,
        startedAt,
        ...(startedBeforeWindow ? { startedBeforeWindow: true } : {}),
        ...(atLookbackEdge ? { startNote: "the first error is at the edge of the 7 days of data: it may have started earlier" } : {}),
        ...(lead ? { deployLead: { version: lead.version, previousVersion: lead.previousVersion, status: lead.status, deployedAt: lead.timestamp, minutesBeforeFirstError: Math.round((Date.parse(startedAt) - Date.parse(lead.timestamp)) / MINUTE), summary: lead.summary, note: "a deploy shortly before the first error is a lead, not proof" } } : {}),
      });
    }
    this.audit({ tool: "classify_failure", source: source.name, tenantId, filters: { service }, window, groups: out.length });
    const t = this.tenants.find((x) => x.id === tenantId);
    return {
      tenantId,
      tier: t?.tier,
      source: source.name,
      window: { from: window.from.toISOString(), to: window.to.toISOString() },
      rules: "Category from HTTP status, error code, upstream host and latency first; message words only when those say nothing; unknown when no rule matched. Whether other tenants have the same failure: get_tenant_risk.",
      groups: out,
      ...(out.length ? {} : { hint: await this.emptyHint(source, tenantId, window) }),
    };
  }

  // The 5xx failures of one service across tenants, for correlate_metrics: stack-trace groups by fingerprint, when
  // the first 5xx after a time happened, and the upstream hosts the failures went to. Reads each known tenant's logs
  // separately (every query stays tenant-scoped) and returns code and counts. The exception message, which may carry
  // a tenant's data, is returned only for the focus tenant's own records, never across tenants.
  // With slowAtMs it also finds the first request at least that slow after firstAfter (a failure that began as a
  // slowdown). For each stack group it counts the records since firstAfter (to see a known exception's rate jump),
  // and for the focus tenant it counts its own 5xx since firstAfter and how many went to hosts outside the platform.
  async serviceFailures(service: string, window: Window, opts: { focusTenant?: string; firstAfter?: Date; slowAtMs?: number; sourceName?: string } = {}) {
    if (opts.focusTenant) this.requireTenant(opts.focusTenant);
    const source = this.pick(opts.sourceName);
    type StackGroup = { fingerprint: string; exception: string; owner?: string; frames: string[]; count: number; countSince: number; tenants: Map<string, number>; firstSeen: string; lastSeen: string; message?: string };
    const groups = new Map<string, StackGroup>();
    const upstreams = new Map<string, { count: number; outside: boolean }>();
    let failures = 0;
    let withStack = 0;
    let firstAfter: string | undefined;
    let firstSlowAfter: string | undefined;
    const after = opts.firstAfter?.getTime();
    const focus = { failures: 0, outside: 0, hosts: new Set<string>() };
    for (const t of this.tenants) {
      const rows = await source.query({ tenantId: t.id, service, from: window.from, to: window.to }); // newest first
      for (const r of rows) {
        const since = after !== undefined && Date.parse(r.timestamp) >= after;
        if (since && opts.slowAtMs !== undefined && typeof r.status === "number" && (r.latencyMs ?? 0) >= opts.slowAtMs && (!firstSlowAfter || r.timestamp < firstSlowAfter)) firstSlowAfter = r.timestamp;
        if ((r.status ?? 0) < 500) continue;
        failures++;
        if (since && t.id === opts.focusTenant) {
          focus.failures++;
          if (r.upstream && !isPlatformHost(r.upstream)) { focus.outside++; focus.hosts.add(r.upstream); }
        }
        if (opts.firstAfter && Date.parse(r.timestamp) >= opts.firstAfter.getTime() && (!firstAfter || r.timestamp < firstAfter)) firstAfter = r.timestamp;
        if (r.upstream) {
          const u = upstreams.get(r.upstream) ?? { count: 0, outside: !isPlatformHost(r.upstream) };
          u.count++;
          upstreams.set(r.upstream, u);
        }
        const parsed = r.stackTrace ? parseStack(r.stackTrace) : undefined;
        if (!parsed) continue;
        withStack++;
        const fp = fingerprint(parsed);
        const g: StackGroup = groups.get(fp) ?? { fingerprint: fp, exception: parsed.exception, owner: owner(parsed), frames: keyFrames(parsed).map((f) => `${f.className}.${f.method}(${f.location})`), count: 0, countSince: 0, tenants: new Map(), firstSeen: r.timestamp, lastSeen: r.timestamp };
        g.count++;
        if (since) g.countSince++;
        g.tenants.set(t.id, (g.tenants.get(t.id) ?? 0) + 1);
        if (r.timestamp < g.firstSeen) g.firstSeen = r.timestamp;
        if (r.timestamp > g.lastSeen) g.lastSeen = r.timestamp;
        if (t.id === opts.focusTenant && g.message === undefined && parsed.message) g.message = maskText(parsed.message);
        groups.set(fp, g);
      }
    }
    this.audit({ tool: "correlate_metrics", source: source.name, ...(opts.focusTenant ? { tenantId: opts.focusTenant } : {}), filters: { service }, window, failures, stackGroups: groups.size });
    return {
      source: source.name,
      failures,
      withStack,
      ...(firstAfter ? { firstFailureAfter: firstAfter } : {}),
      ...(firstSlowAfter ? { firstSlowAfter } : {}),
      ...(opts.focusTenant ? { focus: { tenantId: opts.focusTenant, failuresSince: focus.failures, outsideSince: focus.outside, outsideHosts: [...focus.hosts].sort() } } : {}),
      upstreams: [...upstreams].map(([host, u]) => ({ host, outside: u.outside, count: u.count })).sort((a, b) => b.count - a.count),
      stacks: [...groups.values()].sort((a, b) => b.count - a.count).map((g) => ({
        fingerprint: g.fingerprint,
        exception: g.exception,
        ...(g.owner ? { codeOwner: g.owner } : { codeOwner: "library code only" }),
        topFrames: g.frames,
        count: g.count,
        ...(after !== undefined ? { countSinceFailureBegan: g.countSince } : {}),
        tenants: [...g.tenants].map(([tenantId, count]) => ({ tenantId, count })),
        firstSeen: g.firstSeen,
        lastSeen: g.lastSeen,
        ...(g.message !== undefined ? { message: g.message } : {}),
      })),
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
      masking: "Emails, IPv4 and IPv6 addresses, phone numbers, bearer tokens, JWTs and Basic credentials, API keys and card numbers are replaced with [EMAIL], [IP], [PHONE], [TOKEN], [API_KEY], [CARD] before any output.",
    };
  }
}

