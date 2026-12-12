// Tests for correlate_request and classify_failure, and for the request paths in the sample data.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { JsonlLogSource } from "../dist/sources/jsonl.js";
import { OciLqlMockSource } from "../dist/sources/oci-lql-mock.js";
import { ElkLogSource } from "../dist/sources/elk.js";
import { LogService, loadTenants, resolveWindow } from "../dist/logs.js";
import { DeployHistory } from "../dist/deploys.js";
import { classifyGroup, isPlatformHost, sharedScope, sideFor } from "../dist/classify.js";
import { startFakeEs } from "../test-support/fake-es.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const TENANTS = resolve(ROOT, "..", "..", "data", "tenants.json");
const WEEK = resolveWindow({ sinceMinutes: 10_080 });

let dir, logFile, deployFile, records, logs, deploys;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "log-mcp-cc-"));
  logFile = join(dir, "app-logs.jsonl");
  deployFile = join(dir, "deploys.jsonl");
  execFileSync(process.execPath, [join(ROOT, "dist", "generate.js"), "--out", logFile], { stdio: "pipe" });
  records = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  logs = new LogService([new JsonlLogSource(logFile), new OciLqlMockSource(logFile)], loadTenants(TENANTS), join(dir, "audit.jsonl"));
  deploys = DeployHistory.fromFile(deployFile);
});
after(() => rmSync(dir, { recursive: true, force: true }));

const failing = (pred) => records.find((r) => pred(r) && r.level !== "debug");

test("sample data: each failing incident request has one upstream hop, a debug line with no status", () => {
  const byId = Map.groupBy(records, (r) => r.requestId);
  const multi = [...byId.values()].filter((v) => v.length > 1);
  const paths = multi.map((v) => v.sort((a, b) => a.timestamp.localeCompare(b.timestamp)).map((r) => r.service).join(" -> "));
  const count = (p) => paths.filter((x) => x === p).length;
  assert.equal(count("delivery-queue -> webhooks"), 60);
  assert.equal(count("public-api -> auth"), 20);
  assert.equal(count("public-api -> payments-api"), 48);
  assert.equal(count("public-api -> reporting"), 30);
  for (const v of multi) {
    const [hop, fail] = v;
    assert.equal(hop.level, "debug");
    assert.equal(hop.status, undefined); // never counted as an error
    assert.equal(hop.tenant_id, fail.tenant_id);
    assert.ok(!/@|sk_live|Bearer/.test(hop.message), "hops carry no PII");
  }
});

test("hops leave error counts and groups as they were", async () => {
  const s = await logs.errorSummary("tenant-a", WEEK);
  assert.equal(s.errorRecords, 60 + 20 + 12); // webhooks 502, auth 504, payments 500
  assert.deepEqual(s.groups.map((g) => `${g.service} ${g.status}`), ["webhooks 502", "auth 504", "payments-api 500"]);
});

test("correlate_request: one request across services, oldest first, with the failing hop", async () => {
  const fail = failing((r) => r.service === "auth" && r.status === 504);
  const c = await logs.correlate("tenant-a", fail.requestId, WEEK);
  assert.equal(c.outcome, "failed");
  assert.equal(c.path, "public-api → auth");
  assert.deepEqual(c.failingHop, { service: "auth", offsetMs: c.timeline[1].offsetMs, status: 504, errorCode: "504" });
  assert.ok(c.timeline[1].offsetMs >= 30_000 && c.timeline[1].offsetMs < 30_100, "the hop is logged one latency (30 s) before the timeout");
  assert.equal(c.timeline[0].offsetMs, 0);
  const text = JSON.stringify(c);
  for (const raw of ["@tenant-a.example", "198.51.100.", "eyJhbGci"]) assert.ok(!text.includes(raw), `leaked ${raw}`);
  assert.ok(c.redactions.email >= 1 && c.redactions.ip >= 1 && c.redactions.token >= 1);
  const ok = records.find((r) => r.level === "info" && r.tenant_id === "tenant-a");
  const single = await logs.correlate("tenant-a", ok.requestId, WEEK);
  assert.equal(single.outcome, "succeeded");
  assert.equal(single.path, ok.service);
  assert.equal(single.failingHop, undefined);
});

test("correlate_request: another tenant's request ID gets the same answer as a made-up one", async () => {
  const theirs = failing((r) => r.tenant_id === "tenant-b" && r.service === "payments-api");
  const a = await logs.correlate("tenant-a", theirs.requestId, WEEK);
  const b = await logs.correlate("tenant-a", "req_doesnotexist", WEEK);
  assert.equal(a.outcome, "not_found");
  assert.equal(a.records, 0);
  assert.deepEqual({ ...a, requestId: "x", nativeQuery: "x" }, { ...b, requestId: "x", nativeQuery: "x" }); // no oracle
  assert.ok(!JSON.stringify(a).includes("tenant-b"));
});

test("correlate_request returns the same timeline from JSONL, the OCI mock and Elasticsearch", async () => {
  const es = await startFakeEs();
  es.load("app-logs", records);
  try {
    const multi = new LogService([new JsonlLogSource(logFile), new OciLqlMockSource(logFile), new ElkLogSource({ url: es.url, index: "app-logs", username: "triage_reader", password: "reader-pw" })], loadTenants(TENANTS));
    const fail = failing((r) => r.service === "webhooks" && r.status === 502);
    const strip = ({ source, nativeQuery, ...c }) => c;
    const [j, o, e] = await Promise.all(["jsonl", "oci-logging-mock", "elasticsearch"].map((s) => multi.correlate("tenant-a", fail.requestId, WEEK, s)));
    assert.deepEqual(strip(o), strip(j));
    assert.deepEqual(strip(e), strip(j));
    assert.equal(j.path, "delivery-queue → webhooks");
    assert.match(o.nativeQuery, new RegExp(`data.requestId = '${fail.requestId}'`));
    assert.match(e.nativeQuery, new RegExp(`"requestId":"${fail.requestId}"`));
  } finally {
    await es.close();
  }
});

test("classify_failure on the sample incidents", async () => {
  const a = await logs.classify("tenant-a", WEEK, undefined, deploys);
  const by = Object.fromEntries(a.groups.map((g) => [`${g.service} ${g.status ?? g.level}`, g]));
  assert.equal(by["webhooks 502"].category, "upstream_unreachable");
  assert.deepEqual(by["webhooks 502"].evidence, ["HTTP 502"]);
  assert.equal(by["webhooks 502"].likelySide, "customer");
  assert.match(by["webhooks 502"].sideReason, /hooks\.acme-corp\.example is outside the platform/);
  assert.equal(by["auth 504"].category, "timeout");
  assert.equal(by["auth 504"].likelySide, "unknown");
  assert.equal(by["payments-api 500"].category, "timeout");
  assert.deepEqual(by["payments-api 500"].evidence, ["the message mentions a timeout"]); // HTTP 500 alone says nothing
  assert.equal(by["payments-api 500"].likelySide, "platform (deploy lead)");
  assert.equal(by["payments-api 500"].deployLead.version, "v2.3");
  assert.equal(by["webhooks 502"].deployLead, undefined); // webhooks v1.8 went out days before
  const c = await logs.classify("tenant-c", WEEK, undefined, deploys);
  const cats = Object.fromEntries(c.groups.map((g) => [`${g.service} ${g.status ?? g.level}`, g.category]));
  assert.equal(cats["public-api 429"], "rate_limited");
  assert.equal(cats["reporting 504"], "timeout");
  const d = await logs.classify("tenant-d", WEEK, undefined, deploys);
  assert.deepEqual(d.groups.map((g) => g.category).sort(), ["backlog", "backlog", "timeout"]); // queue depth, 10-minute deliveries, payments
  const b = await logs.classify("tenant-b", WEEK, "search", deploys);
  assert.equal(b.groups[0].category, "job_stalled");
  assert.equal(b.groups[0].deployLead, undefined); // search v4.1 went out after the job had stopped: never a lead
  assert.ok(!JSON.stringify([a, b, c, d]).match(/@[a-z-]+\.example|sk_live|Bearer/), "no log text in the output");
});

test("a short window still finds when the failure began, and its deploy lead", async () => {
  const day = await logs.classify("tenant-a", resolveWindow({ sinceMinutes: 1440 }), "payments-api", deploys);
  const g = day.groups[0];
  assert.equal(g.startedBeforeWindow, true); // the 500s began about two days ago
  assert.ok(Date.parse(g.startedAt) < Date.parse(day.window.from));
  assert.equal(g.deployLead?.version, "v2.3");
  assert.ok(g.deployLead.minutesBeforeFirstError >= 0 && g.deployLead.minutesBeforeFirstError < 24 * 60);
  assert.match(g.deployLead.note, /lead, not proof/);
});

test("rules use structured fields first, and say unknown rather than guess, on messages the generator never writes", () => {
  const g = (o) => ({ service: "svc", level: "error", upstreams: [], messages: [], ...o });
  assert.equal(classifyGroup(g({ status: 503, upstreams: ["ledger.internal"] })).category, "upstream_unreachable");
  assert.equal(sideFor(g({ status: 503, upstreams: ["ledger.internal"] }), { category: "upstream_unreachable" }).likelySide, "unknown"); // internal host
  assert.equal(sideFor(g({ status: 502, upstreams: ["api.partner.example"] }), { category: "upstream_unreachable" }).likelySide, "customer");
  // status wins over words: a 502 whose message talks about a queue is still an upstream failure
  assert.deepEqual(classifyGroup(g({ status: 502, messages: ["queue_depth=5 while proxying"] })), { category: "upstream_unreachable", evidence: ["HTTP 502"] });
  assert.equal(classifyGroup(g({ status: 500, messages: ["Read timed out after 10s calling ledger"] })).category, "timeout");
  assert.equal(classifyGroup(g({ status: 500, messages: ["dial tcp 10.0.0.4:5432: connection refused"] })).category, "upstream_unreachable");
  assert.equal(classifyGroup(g({ status: 500, messages: ["NullPointerException in InvoiceMapper"] })).category, "unknown");
  assert.equal(classifyGroup(g({ level: "warn", messages: ["disk usage at 91%"] })).category, "unknown");
  assert.equal(classifyGroup(g({ level: "warn", messages: ["nightly migration 0042 failed on step 3"] })).category, "job_stalled");
  assert.equal(classifyGroup(g({ status: 200, level: "warn", maxLatencyMs: 120_000 })).category, "backlog");
  assert.equal(classifyGroup(g({ status: 400, errorCode: "ERR-429" })).category, "rate_limited");
  assert.ok(isPlatformHost("payments-api") && isPlatformHost("db.svc.cluster.local") && !isPlatformHost("hooks.acme-corp.example"));
});

test("a deploy is a lead only if it finished before the first error and within 24 hours of it", () => {
  const h = new DeployHistory([
    { timestamp: "2026-12-10T10:00:00Z", service: "api", version: "v2", previousVersion: "v1", status: "succeeded", summary: "x" },
    { timestamp: "2026-12-10T14:00:00Z", service: "api", version: "v3", previousVersion: "v2", status: "succeeded", summary: "y" },
  ]);
  assert.equal(h.leadFor("api", new Date("2026-12-10T12:00:00Z"))?.version, "v2");
  assert.equal(h.leadFor("api", new Date("2026-12-10T15:00:00Z"))?.version, "v3"); // the latest before the error
  assert.equal(h.leadFor("api", new Date("2026-12-11T10:30:00Z"))?.version, "v3");
  assert.equal(h.leadFor("api", new Date("2026-12-11T14:30:00Z")), undefined); // more than 24 hours after
  assert.equal(h.leadFor("api", new Date("2026-12-10T09:00:00Z")), undefined); // the deploy came after the error
  assert.equal(h.leadFor("other", new Date("2026-12-10T12:00:00Z")), undefined);
});

test("MCP server over stdio: the two new tools are read-only, take a source, and validate the request ID", async () => {
  const env = { ...process.env, LOG_FILE: logFile, DEPLOY_FILE: deployFile, LOG_AUDIT_FILE: join(dir, "audit.jsonl"), TENANTS_FILE: TENANTS, MCP_LOG_FILE: "off" };
  const client = new Client({ name: "cc-test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], env, stderr: "ignore" }));
  try {
    const tools = (await client.listTools()).tools;
    for (const name of ["correlate_request", "classify_failure"]) {
      const t = tools.find((x) => x.name === name);
      assert.equal(t.annotations.readOnlyHint, true, name);
      assert.deepEqual(t.inputSchema.properties.source.enum, ["jsonl", "oci-logging-mock"], name);
    }
    assert.equal(tools.find((t) => t.name === "correlate_request").inputSchema.properties.sinceMinutes.default, 10_080);
    const fail = failing((r) => r.service === "webhooks" && r.status === 502);
    const c = JSON.parse((await client.callTool({ name: "correlate_request", arguments: { tenantId: "tenant-a", requestId: fail.requestId } })).content[0].text);
    assert.equal(c.path, "delivery-queue → webhooks");
    const k = JSON.parse((await client.callTool({ name: "classify_failure", arguments: { tenantId: "tenant-a", sinceMinutes: 10_080, source: "oci-logging-mock" } })).content[0].text);
    assert.equal(k.source, "oci-logging-mock");
    assert.equal(k.groups.find((g) => g.service === "payments-api").deployLead.version, "v2.3");
    for (const bad of ["req_x' or '1'='1", "*", ""]) {
      const r = await client.callTool({ name: "correlate_request", arguments: { tenantId: "tenant-a", requestId: bad } }).catch((e) => e);
      assert.match(String(r.message ?? r.content?.[0]?.text), /-32602|Input validation/, bad);
    }
  } finally {
    await client.close();
  }
});

test("TLS and certificate failures are an unreachable upstream, by error code or by message", () => {
  const g = (o) => ({ service: "webhooks", level: "error", upstreams: [], messages: [], ...o });
  assert.deepEqual(classifyGroup(g({ errorCode: "ERR_TLS_HANDSHAKE" })), { category: "upstream_unreachable", evidence: ["error code ERR_TLS_HANDSHAKE (TLS)"] });
  assert.equal(classifyGroup(g({ errorCode: "ERR_CERT_EXPIRED" })).category, "upstream_unreachable");
  assert.equal(classifyGroup(g({ messages: ["x509: certificate signed by unknown authority"] })).category, "upstream_unreachable");
  assert.equal(classifyGroup(g({ messages: ["SSL handshake failed with peer"] })).category, "upstream_unreachable");
  assert.equal(classifyGroup(g({ messages: ["certificate rotation scheduled for Friday"] })).category, "unknown"); // the word alone is not a failure
});

test("a failure is shared only with enough of it in each tenant, and not each against its own outside host", () => {
  const t = (tenantId, count, upstreams = []) => ({ tenantId, count, upstreams });
  assert.equal(sharedScope([t("a", 60), t("b", 1)], 60).shared, false); // one stray error
  assert.deepEqual(sharedScope([t("a", 60), t("b", 1)], 60).stray, [{ tenantId: "b", count: 1 }]);
  assert.equal(sharedScope([t("a", 25), t("b", 2)], 25).shared, false); // two are still noise
  assert.equal(sharedScope([t("a", 10), t("b", 2)], 10).shared, false); // a small incident: the floor of 3 still applies
  assert.equal(sharedScope([t("a", 25), t("b", 5), t("c", 4), t("d", 3)], 25).shared, true); // uneven but real
  assert.equal(sharedScope([t("a", 200), t("b", 15)], 200).shared, false); // under a tenth of the largest
  const own = sharedScope([t("a", 60, ["hooks.acme.example"]), t("d", 60, ["hooks.tenant-d.example"])], 60);
  assert.equal(own.independent, true);
  assert.equal(own.shared, false);
  assert.equal(sharedScope([t("a", 60, ["edge-gateway"]), t("d", 60, ["edge-gateway"])], 60).shared, true); // a platform host
  assert.equal(sharedScope([t("a", 60, ["api.provider.example"]), t("d", 60, ["api.provider.example"])], 60).shared, true); // the same outside provider
  assert.equal(sharedScope([t("a", 10), t("b", 10)], 10).shared, true); // no upstream to go on: shared
});

test("get_tenant_risk lists look-alikes that are not shared, with the reason, and summaries name the upstream", async () => {
  const dir2 = mkdtempSync(join(tmpdir(), "log-mcp-shared-"));
  try {
    const f = join(dir2, "logs.jsonl");
    const now = Date.now();
    const rec = (tenant, i, host) => ({ requestId: `req_${tenant}${i}`, timestamp: new Date(now - (i + 1) * 60_000).toISOString(), tenant_id: tenant, service: "webhooks", level: "error", status: 502, errorCode: "502", upstream: host, message: "upstream connect error (502)" });
    const rows = [...Array.from({ length: 20 }, (_, i) => rec("tenant-a", i, "hooks.acme.example")), rec("tenant-b", 1, "hooks.b.example"),
      ...Array.from({ length: 20 }, (_, i) => rec("tenant-c", i, "hooks.c.example")), ...Array.from({ length: 20 }, (_, i) => rec("tenant-d", i, "hooks.c.example"))];
    writeFileSync(f, rows.map((r) => JSON.stringify(r)).join("\n"));
    const svc = new LogService(new JsonlLogSource(f), loadTenants(TENANTS));
    const w = resolveWindow({ sinceMinutes: 1440 });
    const r = await svc.tenantRisk(w);
    // a and c/d: a has its own host; c and d share one outside host, so with a they are not "each its own"
    assert.equal(r.sharedFailures.length, 1);
    assert.deepEqual(r.sharedFailures[0].tenants, ["tenant-a", "tenant-c", "tenant-d"]);
    assert.deepEqual(r.sharedFailures[0].alsoSeenIn, [{ tenantId: "tenant-b", count: 1 }]);
    const s = await svc.errorSummary("tenant-a", w);
    assert.deepEqual(s.groups[0].upstreams, [{ host: "hooks.acme.example", outside: true, count: 20 }]);
    // two tenants, each its own outside host: not shared, and said why
    writeFileSync(f, [...Array.from({ length: 20 }, (_, i) => rec("tenant-a", i, "hooks.acme.example")), ...Array.from({ length: 20 }, (_, i) => rec("tenant-d", i, "hooks.d.example"))].map((x) => JSON.stringify(x)).join("\n"));
    const r2 = await new LogService(new JsonlLogSource(f), loadTenants(TENANTS)).tenantRisk(w);
    assert.equal(r2.sharedFailures.length, 0);
    assert.match(r2.notShared[0].reason, /each tenant fails against its own outside host/);
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }
});
