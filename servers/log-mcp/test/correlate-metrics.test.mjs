// Tests for stack-trace fingerprints and correlate_metrics: the pure rules (parseStack, fingerprint, owner,
// findOnset, verdict), then the whole correlation over generated logs, metrics and deploys, and the tool over stdio.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fingerprint, keyFrames, owner, parseStack } from "../dist/stack.js";
import { GAP_STEPS, correlateMetrics, findOnset, verdict } from "../dist/correlate.js";
import { LogService, UnknownTenantError, loadTenants } from "../dist/logs.js";
import { JsonlLogSource } from "../dist/sources/jsonl.js";
import { OciLqlMockSource } from "../dist/sources/oci-lql-mock.js";
import { MetricsService } from "../dist/metrics/service.js";
import { FileMetricSource } from "../dist/metrics/file.js";
import { OciMonitoringMockSource } from "../dist/metrics/oci-mql-mock.js";
import { DeployHistory } from "../dist/deploys.js";

const ROOT = resolve(import.meta.dirname, "..");
const TENANTS = resolve(ROOT, "..", "..", "data", "tenants.json");
const END = new Date("2026-12-12T12:00:00Z");

const trace = (exception, frames) => [exception, ...frames.map((f) => `\tat ${f}`)].join("\n");
const TIMEOUT = trace("com.example.payments.provider.ProviderTimeoutException: provider call exceeded 5000 ms", [
  "com.example.payments.provider.V4Client.charge(V4Client.java:212)",
  "com.example.payments.ChargeService.capture(ChargeService.java:88)",
  "com.example.payments.api.PaymentsController.create(PaymentsController.java:41)",
  "org.springframework.web.servlet.FrameworkServlet.service(FrameworkServlet.java:883)",
]);

test("a fingerprint is the exception and the top platform frames: line numbers and library frames do not matter", () => {
  const p = parseStack(TIMEOUT);
  assert.equal(p.exception, "com.example.payments.provider.ProviderTimeoutException");
  assert.equal(p.message, "provider call exceeded 5000 ms");
  assert.equal(p.frames.length, 4);
  assert.deepEqual(keyFrames(p).map((f) => f.method), ["charge", "capture", "create"]);
  const moved = parseStack(TIMEOUT.replace("V4Client.java:212", "V4Client.java:230").replace("FrameworkServlet.service", "DispatcherServlet.doDispatch"));
  assert.equal(fingerprint(moved), fingerprint(p)); // a rebuilt line or another framework frame: same failure
  const npe = parseStack(TIMEOUT.replace("com.example.payments.provider.ProviderTimeoutException", "java.lang.NullPointerException"));
  assert.notEqual(fingerprint(npe), fingerprint(p)); // another exception
  const path = parseStack(TIMEOUT.replace("ChargeService.capture", "RefundService.refund"));
  assert.notEqual(fingerprint(path), fingerprint(p)); // another code path
  assert.match(fingerprint(p), /^[0-9a-f]{12}$/);
});

test("the owner is the service of the top platform frame; library-only traces have none; non-traces are refused", () => {
  assert.equal(owner(parseStack(TIMEOUT)), "payments-api");
  assert.equal(owner(parseStack(trace("java.lang.IllegalStateException: closed", ["okhttp3.RealCall.execute(RealCall.java:9)", "com.example.publicapi.SearchClient.query(SearchClient.java:3)"]))), "public-api");
  assert.equal(owner(parseStack(trace("java.io.IOException: x", ["com.example.billing.Ledger.post(Ledger.java:1)"]))), "billing"); // unknown package: its name
  // public-api calls search's client library, which throws: the top platform frame is search's
  assert.equal(owner(parseStack(trace("com.example.search.IndexUnavailableException: alias missing", ["com.example.search.client.SearchClient.query(SearchClient.java:77)", "com.example.publicapi.ProjectsController.list(ProjectsController.java:30)"]))), "search");
  const lib = parseStack(trace("java.net.SocketTimeoutException: Read timed out", ["java.net.SocketInputStream.read(SocketInputStream.java:1)", "okhttp3.Http1.read(Http1.java:2)"]));
  assert.equal(owner(lib), undefined);
  assert.deepEqual(keyFrames(lib).map((f) => f.method), ["read", "read"]); // no platform frame: the top frames
  assert.equal(parseStack("upstream connect error (502)"), undefined);
  assert.equal(parseStack("java.lang.RuntimeException: no frames"), undefined);
  assert.equal(parseStack(trace("com.example.webhooks.Sender$GaveUpException: gave up", ["com.example.webhooks.Sender$Retry.<init>(Sender.java:5)"])).frames[0].method, "<init>");
});

// hourly points: bad5xx and slow are lists of hour indexes
const series = (n, { e5 = [], slow = [], none = [] } = {}) => Array.from({ length: n }, (_, i) => ({
  t: new Date(END.getTime() - (n - i) * 3_600_000).toISOString(),
  requests: none.includes(i) ? 0 : 6,
  errors5xx: e5.includes(i) ? 2 : 0,
  errors4xx: 0,
  p95LatencyMs: none.includes(i) ? null : slow.includes(i) ? 9_000 : 400,
}));

test("the onset is the start of the latest bad period; 5xx and latency are found apart", () => {
  assert.equal(findOnset(series(168), "5xx"), undefined);
  const one = findOnset(series(168, { e5: [100, 104, 110, 120, 131] }), "5xx");
  assert.deepEqual([one.index, one.last, one.badSteps], [100, 131, 5]);
  assert.equal(one.ongoing, false); // the last bad hour is 37 hours ago
  const stray = findOnset(series(168, { e5: [20, 150, 158, 167] }), "5xx"); // a stray error days earlier is its own period
  assert.deepEqual([stray.index, stray.ongoing], [150, true]);
  assert.equal(findOnset(series(168, { e5: [150 - GAP_STEPS, 150] }), "5xx").index, 150 - GAP_STEPS); // within the gap: one period
  assert.equal(findOnset(series(168, { e5: [150 - GAP_STEPS - 1, 150] }), "5xx").index, 150);
  const both = series(168, { e5: [160, 165], slow: [150, 155, 160] });
  assert.equal(findOnset(both, "5xx").index, 160);
  assert.equal(findOnset(both, "latency").index, 150); // a backlog that began earlier is not the 5xx onset
  assert.equal(findOnset(series(168, { none: [5, 6, 7] }), "latency"), undefined); // empty hours are not slow
  assert.equal(findOnset(series(168, { e5: [160] }), "latency"), undefined); // failing is not slow
  assert.equal(findOnset(series(168, { slow: [100] }), "5xx"), undefined); // slow is not failing
});

const at = (h) => new Date(END.getTime() - h * 3_600_000).toISOString();
const base = { service: "payments-api", onsetAt: at(48), stacks: [], failuresAfter: 40, upstreams: [], ownerLeads: {}, last24h: { requests: 100, errors4xx: 0 }, backgroundStacks: 0 };
const deploy = (service, hoursAgo, version = "v2.3") => ({ timestamp: at(hoursAgo), service, version, previousVersion: "v2.2", status: "succeeded", summary: "x" });
const stack = (codeOwner, firstHoursAgo, exception = "com.example.X") => ({ fingerprint: "abc123abc123", exception, codeOwner, firstSeen: at(firstHoursAgo), count: 40 });

test("verdict: a new exception in the service's own code is the platform's, with a deploy lead when there is one", () => {
  const lead = verdict({ ...base, stacks: [stack("payments-api", 47.9)], lead: deploy("payments-api", 50) });
  assert.equal(lead.likelySide, "platform (deploy lead)");
  assert.match(lead.finding, /regression in payments-api.*v2\.3/);
  assert.ok(lead.reasons.some((r) => /a lead, not proof/.test(r)));
  assert.equal(verdict({ ...base, stacks: [stack("payments-api", 47.9)] }).likelySide, "platform");
  // the same exception seen long before the failure began is a known error, not what changed
  const old = verdict({ ...base, stacks: [stack("payments-api", 120)], upstreams: [{ host: "hooks.acme.example", outside: true, count: 40 }] });
  assert.equal(old.likelySide, "customer");
  assert.ok(old.reasons.some((r) => /already seen before the failure began/.test(r)));
});

test("verdict: a new stack in another service's code points there, with that service's deploy", () => {
  const v = verdict({ ...base, service: "public-api", stacks: [stack("search", 47)], ownerLeads: { search: deploy("search", 49, "v4.1") } });
  assert.equal(v.likelySide, "platform");
  assert.match(v.finding, /comes from search/);
  assert.ok(v.reasons.some((r) => /search v4\.1 was deployed/.test(r)));
  // a library-only stack decides nothing on its own
  assert.equal(verdict({ ...base, stacks: [stack("library code only", 47)] }).likelySide, "unknown");
});

test("verdict: without a new stack, the upstream host, latency and deploys decide, or nothing does", () => {
  const outside = verdict({ ...base, upstreams: [{ host: "hooks.acme.example", outside: true, count: 30 }, { host: "edge-gateway", outside: false, count: 10 }] });
  assert.equal(outside.likelySide, "customer");
  assert.match(outside.reasons[0], /hooks\.acme\.example, outside the platform/);
  assert.equal(verdict({ ...base, upstreams: [{ host: "hooks.acme.example", outside: true, count: 10 }] }).likelySide, "unknown"); // a quarter of the failures: not enough
  assert.equal(verdict({ ...base, lead: deploy("payments-api", 50) }).likelySide, "platform (deploy lead)");
  assert.match(verdict({ ...base, failuresAfter: 0 }).finding, /Slower without failing/);
  assert.match(verdict({ ...base, onsetAt: undefined, last24h: { requests: 100, errors4xx: 12 } }).finding, /Client errors: 12 requests rejected with 4xx/);
  assert.equal(verdict({ ...base, onsetAt: undefined, last24h: { requests: 1000, errors4xx: 12 } }).likelySide, "unknown"); // 1.2 %: not a pattern
  assert.match(verdict({ ...base, onsetAt: undefined, backgroundStacks: 3 }).finding, /background errors/);
  assert.match(verdict({ ...base, onsetAt: undefined }).finding, /No failure/);
});

test("verdict: a known exception whose rate jumped counts as what changed; one that did not stays a known error", () => {
  const spiking = { ...stack("payments-api", 120), rateJumped: true, countSinceFailureBegan: 30 };
  const v = verdict({ ...base, stacks: [spiking], lead: deploy("payments-api", 50) });
  assert.equal(v.likelySide, "platform (deploy lead)");
  assert.match(v.reasons[0], /jumped to 30 times since the failure began, in payments-api's own code/);
  assert.ok(v.reasons.some((r) => /its rate jumped, so it counts as what changed/.test(r)));
  assert.ok(!v.reasons.some((r) => /a known error, not what changed/.test(r)));
});

test("verdict: the reporting tenant's own-endpoint failures are its side, even next to a platform exception elsewhere", () => {
  const elsewhere = { ...stack("payments-api", 47), tenants: [{ tenantId: "tenant-b", count: 4 }, { tenantId: "tenant-c", count: 4 }] };
  const focus = { tenantId: "tenant-a", failuresSince: 30, outsideSince: 30, outsideHosts: ["hooks.acme.example"] };
  const v = verdict({ ...base, stacks: [elsewhere], lead: deploy("payments-api", 50), focus });
  assert.equal(v.likelySide, "customer");
  assert.match(v.finding, /Client side for tenant-a/);
  assert.ok(v.reasons.some((r) => /Separate finding: com\.example\.X in payments-api's code affects tenant-b, tenant-c, not tenant-a; payments-api v2\.3 was deployed/.test(r)));
  // the focus tenant has the new exception too: the platform's
  const inFocus = { ...elsewhere, tenants: [...elsewhere.tenants, { tenantId: "tenant-a", count: 2 }] };
  assert.equal(verdict({ ...base, stacks: [inFocus], lead: deploy("payments-api", 50), focus }).likelySide, "platform (deploy lead)");
  // most of its failures inside the platform: not its side
  assert.equal(verdict({ ...base, stacks: [elsewhere], focus: { ...focus, outsideSince: 10 } }).likelySide, "platform");
});

test("verdict: a failure that began as a slowdown says so, and names no deploy after the slowdown", () => {
  const v = verdict({ ...base, stacks: [stack("payments-api", 5)], onsetAt: at(10), beganAsSlowdown: { slowSince: at(10), failingSince: at(5) } });
  assert.equal(v.likelySide, "platform"); // no lead passed: the deploy came after the slowdown began
  assert.match(v.reasons[1] ?? v.reasons[0], /began as a slowdown/);
});

let dir, logFile, metricsFile, auditFile, deploys, tenants;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "log-mcp-correlate-"));
  logFile = join(dir, "app-logs.jsonl");
  metricsFile = join(dir, "metrics.jsonl");
  auditFile = join(dir, "audit.jsonl");
  execFileSync(process.execPath, [join(ROOT, "dist", "generate.js"), "--out", logFile, "--end", END.toISOString()], { stdio: "pipe" });
  deploys = DeployHistory.fromFile(join(dir, "deploys.jsonl"));
  tenants = loadTenants(TENANTS);
});
after(() => rmSync(dir, { recursive: true, force: true }));

const deps = (logSrc = new JsonlLogSource(logFile), metricSrc = new FileMetricSource(metricsFile)) => {
  const logs = new LogService([logSrc], tenants, auditFile);
  return { logs, metrics: new MetricsService([metricSrc], new Set(tenants.map((t) => t.id))), deploys };
};

test("INC-5 end to end: a new exception in payments-api after v2.3, in every tenant: a platform regression", async () => {
  const r = await correlateMetrics(deps(), { service: "payments-api", tenantId: "tenant-b", to: END });
  assert.equal(r.verdict.likelySide, "platform (deploy lead)");
  assert.equal(r.failure.kind, "5xx");
  assert.equal(r.failure.before.errorRate5xx, 0);
  assert.ok(r.failure.since.errorRate5xx > 5 && r.failure.since.medianStepP95LatencyMs >= 5_000);
  assert.deepEqual(r.affectedTenants.map((t) => t.tenantId), ["tenant-a", "tenant-b", "tenant-c", "tenant-d"]);
  assert.equal(r.deployLead.version, "v2.3");
  assert.ok(r.deployLead.minutesBeforeFailure > 0 && r.deployLead.minutesBeforeFailure < 24 * 60);
  assert.equal(r.stacks.length, 1);
  const s = r.stacks[0];
  assert.deepEqual([s.codeOwner, s.count, s.newSinceFailureBegan, s.tenants.length], ["payments-api", 48, true, 4]);
  assert.equal(s.message, "provider call exceeded 5000 ms"); // from tenant-b's own records
  assert.equal(r.failure.beganAt, s.firstSeen); // the first 5xx in the onset hour
});

test("exception messages are shown only for the focus tenant, and the logs are read one tenant at a time", async () => {
  const whole = await correlateMetrics(deps(), { service: "payments-api", to: END });
  assert.equal(whole.stacks[0].message, undefined);
  assert.equal(whole.tenant, "all tenants");
  assert.equal(whole.verdict.likelySide, "platform (deploy lead)"); // the verdict does not depend on the focus
  await assert.rejects(correlateMetrics(deps(), { service: "payments-api", tenantId: "tenant-z", to: END }), UnknownTenantError);
  const audit = readFileSync(auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((a) => a.tool === "correlate_metrics");
  assert.ok(audit.length >= 2 && audit.every((a) => a.failures === 48 && a.stackGroups === 1));
});

test("INC-7 end to end: tenant-a's webhook 502s go to its own endpoint with no stack: client side, and the backlog is kept apart", async () => {
  const r = await correlateMetrics(deps(), { service: "webhooks", tenantId: "tenant-a", to: END });
  assert.equal(r.verdict.likelySide, "customer");
  assert.match(r.verdict.reasons[0], /hooks\.acme-corp\.example, outside the platform/);
  assert.deepEqual(r.affectedTenants.map((t) => t.tenantId), ["tenant-a"]);
  assert.equal(r.stacks.length, 0);
  assert.equal(r.failure.kind, "5xx");
  assert.ok(r.failure.latencyRoseAt < r.failure.beganAt); // tenant-d's backlog began earlier: listed, not merged
});

test("a service with no bad hour says so; a slow-only service is called slower, not failing", async () => {
  assert.match((await correlateMetrics(deps(), { service: "search", to: END })).verdict.finding, /No failure in search/);
  // tenant-d's webhook backlog alone (before tenant-a's 502s began): slow with no 5xx
  const early = await correlateMetrics(deps(), { service: "webhooks", to: new Date(END.getTime() - 7 * 3_600_000) });
  assert.equal(early.failure.kind, "latency");
  assert.match(early.verdict.finding, /Slower without failing/);
});

test("the OCI Logging and OCI Monitoring mocks give the same correlation as the files", async () => {
  for (const service of ["payments-api", "webhooks", "reporting", "auth"]) {
    const files = await correlateMetrics(deps(), { service, to: END });
    const oci = await correlateMetrics(deps(new OciLqlMockSource(logFile), new OciMonitoringMockSource(metricsFile)), { service, to: END });
    const same = (r) => JSON.parse(JSON.stringify({ ...r, sources: undefined }).replaceAll("oci-monitoring-mock", "metrics-file")); // the reasons name the metric source
    assert.deepEqual(same(oci), same(files), service);
    assert.deepEqual(oci.sources, { metrics: "oci-monitoring-mock", logs: "oci-logging-mock" });
  }
});

test("correlate_metrics over stdio: listed read-only, picks sources by name, and checks its input", async () => {
  const env = { ...process.env, LOG_FILE: logFile, LOG_AUDIT_FILE: auditFile, TENANTS_FILE: TENANTS, MCP_LOG_FILE: "off" };
  const client = new Client({ name: "correlate-test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], env, stderr: "ignore" }));
  try {
    const tool = (await client.listTools()).tools.find((t) => t.name === "correlate_metrics");
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.deepEqual(tool.inputSchema.properties.logSource.enum, ["jsonl", "oci-logging-mock"]);
    const call = (args) => client.callTool({ name: "correlate_metrics", arguments: args });
    const r = JSON.parse((await call({ service: "payments-api", tenantId: "TENANT-C", to: END.toISOString(), logSource: "oci-logging-mock", metricSource: "oci-monitoring-mock" })).content[0].text);
    assert.equal(r.verdict.likelySide, "platform (deploy lead)");
    assert.equal(r.tenant, "tenant-c");
    assert.match((await call({ service: "billing", to: END.toISOString() })).content[0].text, /No metrics for service "billing"/);
    const bad = await call({ service: "payments-api", logSource: "splunk" }).catch((e) => e);
    assert.match(String(bad.message ?? bad.content?.[0]?.text), /-32602|Input validation/);
  } finally {
    await client.close();
  }
});
