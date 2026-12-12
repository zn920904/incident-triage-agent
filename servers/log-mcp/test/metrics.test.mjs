// Tests for L7 metrics: counting requests into buckets, the histogram quantile, steps, the OCI Monitoring mock
// (MQL-style queries) against the metrics file, the metrics service, and get_service_metrics over stdio.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LATENCY_BOUNDS_MS, MetricSourceUnavailableError, autoStep, deriveMetricRows, histogramQuantile, latencyBucket, stepStarts } from "../dist/metrics/types.js";
import { FileMetricSource, pointsFromRows } from "../dist/metrics/file.js";
import { MqlError, OciMonitoringMockSource, parseMql, toMql } from "../dist/metrics/oci-mql-mock.js";
import { MetricsService, UnknownServiceError } from "../dist/metrics/service.js";
import { UnknownTenantError, resolveWindow } from "../dist/logs.js";

const ROOT = resolve(import.meta.dirname, "..");
const TENANTS = resolve(ROOT, "..", "..", "data", "tenants.json");
const END = new Date("2026-12-12T12:00:00Z");
const NB = LATENCY_BOUNDS_MS.length + 1;

let dir, logFile, metricsFile, auditFile, file, oci;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "log-mcp-metrics-"));
  logFile = join(dir, "app-logs.jsonl");
  metricsFile = join(dir, "metrics.jsonl");
  auditFile = join(dir, "audit.jsonl");
  execFileSync(process.execPath, [join(ROOT, "dist", "generate.js"), "--out", logFile, "--end", END.toISOString()], { stdio: "pipe" });
  file = new FileMetricSource(metricsFile);
  oci = new OciMonitoringMockSource(metricsFile);
});
after(() => rmSync(dir, { recursive: true, force: true }));

const hist = (pairs) => { const h = new Array(NB).fill(0); for (const [i, n] of pairs) h[i] = n; return h; };

test("the quantile interpolates inside the bucket that holds the rank, as Prometheus's histogram_quantile does", () => {
  assert.equal(histogramQuantile(0.95, hist([])), null); // no requests: no latency
  assert.equal(histogramQuantile(0.95, hist([[0, 20]])), 48); // first bucket starts at 0: 50 * 19/20 = 47.5
  assert.equal(histogramQuantile(0.95, hist([[1, 10]])), 98); // (50, 100]: 50 + 50 * 9.5/10
  assert.equal(histogramQuantile(0.5, hist([[0, 10], [3, 10]])), 50); // the rank ends exactly at the first bucket's top
  assert.equal(histogramQuantile(0.95, hist([[2, 18], [6, 2]])), 3_750); // rank 19 is in (2500, 5000]: 2500 + 2500 * 1/2
  assert.equal(histogramQuantile(0.95, hist([[0, 1], [NB - 1, 19]])), 900_000); // in +Inf: the largest finite bound
});

test("every record with an HTTP status is one request; hops and status-less warnings are not", () => {
  const rec = (o) => ({ timestamp: "2026-12-12T10:07:30Z", tenant_id: "tenant-a", service: "webhooks", level: "info", message: "x", ...o });
  const rows = deriveMetricRows([
    rec({ status: 200, latencyMs: 50 }), // boundary: 50 is in the first bucket (le 50)
    rec({ status: 200, latencyMs: 51 }),
    rec({ status: 429, latencyMs: 10 }),
    rec({ status: 502, latencyMs: 1_500 }),
    rec({ status: 200, latencyMs: 700_000 }), // a 12-minute delivery still counts, as a slow success
    rec({ level: "debug", message: "hop" }), // no status: not a request
    rec({ level: "warn", message: "queue depth" }),
    rec({ timestamp: "2026-12-12T10:10:00Z", status: 200, latencyMs: 80 }), // next 5-minute bucket
    rec({ tenant_id: "tenant-b", status: 500 }), // no latency: lowest bucket
  ]);
  assert.equal(rows.length, 3);
  const [a, aNext, b] = [rows.find((r) => r.tenant_id === "tenant-a" && r.t === "2026-12-12T10:05:00.000Z"), rows.find((r) => r.t === "2026-12-12T10:10:00.000Z"), rows.find((r) => r.tenant_id === "tenant-b")];
  assert.deepEqual([a.requests, a.status2xx, a.status4xx, a.status5xx], [5, 3, 1, 1]);
  assert.deepEqual([a.latency[0], a.latency[1], a.latency[latencyBucket(1_500)], a.latency[latencyBucket(700_000)]], [2, 1, 1, 1]);
  assert.equal(aNext.requests, 1);
  assert.deepEqual([b.status5xx, b.latency[0]], [1, 1]);
});

test("steps are aligned to multiples of the step and the window end is exclusive", () => {
  const q = { service: "webhooks", from: new Date("2026-12-12T10:07:00Z"), to: new Date("2026-12-12T11:00:00Z"), step: "15m" };
  assert.deepEqual(stepStarts(q).map((t) => new Date(t).toISOString().slice(11, 16)), ["10:00", "10:15", "10:30", "10:45"]);
  const row = (t, tenant, n) => ({ t, service: "webhooks", tenant_id: tenant, requests: n, status2xx: n - 1, status4xx: 0, status5xx: 1, latency: hist([[2, n]]) });
  const points = pointsFromRows([row("2026-12-12T10:00:00Z", "tenant-a", 4), row("2026-12-12T10:10:00Z", "tenant-a", 2), row("2026-12-12T10:10:00Z", "tenant-b", 3), row("2026-12-12T11:00:00Z", "tenant-a", 9)], q);
  assert.deepEqual(points.map((p) => p.requests), [9, 0, 0, 0]); // 10:00 and 10:10 merge; 11:00 is outside
  assert.equal(points[0].errors5xx, 3);
  assert.equal(points[1].p95LatencyMs, null);
  assert.deepEqual(pointsFromRows([row("2026-12-12T10:10:00Z", "tenant-b", 3)], { ...q, tenantId: "tenant-a" }).map((p) => p.requests), [0, 0, 0, 0]);
  assert.equal(autoStep(new Date(0), new Date(24 * 3_600_000)), "15m"); // 96 points
  assert.equal(autoStep(new Date(0), new Date(7 * 24 * 3_600_000)), "3h"); // 56 points
});

test("each query becomes four MQL strings: count, 5xx, 4xx and p95, with the interval of the step", () => {
  assert.deepEqual(toMql({ service: "payments-api", tenantId: "tenant-b", from: END, to: END, step: "1h" }), [
    'HttpRequestCount[1h]{service = "payments-api", tenantId = "tenant-b"}.sum()',
    'HttpRequestCount[1h]{service = "payments-api", tenantId = "tenant-b", statusClass = "5xx"}.sum()',
    'HttpRequestCount[1h]{service = "payments-api", tenantId = "tenant-b", statusClass = "4xx"}.sum()',
    'HttpRequestLatency[1h]{service = "payments-api", tenantId = "tenant-b"}.percentile(0.95)',
  ]);
  assert.match(toMql({ service: "auth", from: END, to: END, step: "15m" })[0], /^HttpRequestCount\[15m\]\{service = "auth"\}\.sum\(\)$/);
  assert.throws(() => toMql({ service: 'auth", tenantId = "tenant-b', from: END, to: END, step: "5m" }), MqlError);
});

test("the MQL parser refuses anything outside its small grammar, including values that try to add a dimension", () => {
  const ok = parseMql('HttpRequestLatency[3h]{service = "webhooks", tenantId = "tenant-a"}.percentile(0.5)');
  assert.deepEqual(ok, { metric: "HttpRequestLatency", step: "3h", dims: { service: "webhooks", tenantId: "tenant-a" }, stat: "percentile", q: 0.5 });
  for (const [bad, why] of [
    ['CpuUtilization[5m]{service = "webhooks"}.sum()', /unknown metric/],
    ['HttpRequestCount[7m]{service = "webhooks"}.sum()', /unsupported interval/],
    ['HttpRequestCount[5m]{service = "webhooks", region = "eu"}.sum()', /unknown dimension/],
    ['HttpRequestCount[5m]{tenantId = "tenant-a"}.sum()', /one service/],
    ['HttpRequestCount[5m]{service = "webhooks", tenantId = "tenant-a", tenantId = "tenant-b"}.sum()', /given twice/],
    ['HttpRequestCount[5m]{service = "webhooks", tenantId = "tenant-a\\", tenantId = \\"tenant-b"}.sum()', /dimension|valid value/],
    ['HttpRequestCount[5m]{service = "webhooks", tenantId = "TENANT-A"}.sum()', /valid value/],
    ['HttpRequestCount[5m]{service = "webhooks", statusClass = "3xx"}.sum()', /statusClass/],
    ['HttpRequestCount[5m]{service = "webhooks"}.percentile(0.95)', /percentile/],
    ['HttpRequestLatency[5m]{service = "webhooks", statusClass = "5xx"}.percentile(0.95)', /statusClass/],
    ['HttpRequestLatency[5m]{service = "webhooks"}.percentile(1.5)', /percentile/],
    ['HttpRequestCount[5m]{service = "webhooks"}.sum() || true', /expected/],
  ]) assert.throws(() => parseMql(bad), (e) => e instanceof MqlError && why.test(e.message), bad);
});

test("the OCI Monitoring mock gives the same series as the metrics file for every service, tenant scope and step", async () => {
  const { services, tenants } = await file.stats();
  assert.ok(services.length >= 6 && tenants.length === 4);
  let compared = 0;
  for (const service of services) {
    for (const tenantId of [undefined, ...tenants]) {
      for (const [step, hours] of [["15m", 24], ["1h", 72], ["3h", 168]]) {
        const q = { service, tenantId, from: new Date(END.getTime() - hours * 3_600_000), to: END, step };
        assert.deepEqual(await oci.query(q), await file.query(q), `${service} ${tenantId ?? "all"} ${step}`);
        compared++;
      }
    }
  }
  assert.equal(compared, services.length * 5 * 3);
});

test("the metrics match the generated logs: request and 5xx counts per service and tenant", async () => {
  const logs = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const q = { service: "payments-api", tenantId: "tenant-b", from: new Date(END.getTime() - 7 * 24 * 3_600_000), to: new Date(END.getTime() + 60_000), step: "6h" };
  const points = await file.query(q);
  const own = logs.filter((r) => r.service === "payments-api" && r.tenant_id === "tenant-b" && typeof r.status === "number" && Date.parse(r.timestamp) >= Date.parse(points[0].t) && Date.parse(r.timestamp) < q.to.getTime());
  assert.equal(points.reduce((n, p) => n + p.requests, 0), own.length);
  assert.equal(points.reduce((n, p) => n + p.errors5xx, 0), own.filter((r) => r.status >= 500).length);
});

test("the metrics service checks tenant and service, picks the step, finds the worst steps and audits", async () => {
  const svc = new MetricsService([file, oci], new Set(["tenant-a", "tenant-b", "tenant-c", "tenant-d"]), auditFile);
  const w = resolveWindow({ sinceMinutes: 3 * 1440 }, END);
  await assert.rejects(svc.serviceMetrics({ service: "webhooks", tenantId: "tenant-z", window: w }), UnknownTenantError);
  await assert.rejects(svc.serviceMetrics({ service: "billing", window: w }), (e) => e instanceof UnknownServiceError && /Services with metrics: .*payments-api/.test(e.message));
  const m = await svc.serviceMetrics({ service: "payments-api", window: w });
  assert.equal(m.tenant, "all tenants");
  assert.equal(m.step, "1h");
  assert.ok(m.points.length <= 120);
  assert.equal(m.source, "metrics-file");
  assert.equal(m.nativeQuery, undefined); // the file has no query language
  // INC-5: payments fail since a deploy about 48 h ago, and the failures are slow (5-8 s): both show in the worst steps
  assert.ok(m.totals.errors5xx >= 40 && m.totals.errorRate5xx > 5);
  assert.ok(Date.parse(m.worst5xxStep.t) > END.getTime() - 49 * 3_600_000);
  assert.ok(m.worstLatencyStep.p95LatencyMs >= 5_000);
  assert.equal(m.points.find((p) => p.requests === 0)?.errorRate5xx, undefined); // empty steps stay small
  const viaOci = await svc.serviceMetrics({ service: "payments-api", window: w, source: "oci-monitoring-mock" });
  assert.deepEqual(viaOci.points, m.points);
  assert.equal(viaOci.nativeQuery.length, 4);
  const audit = readFileSync(auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(audit.at(-1).filters, { service: "payments-api", step: "1h" });
  assert.equal(audit.at(-1).source, "oci-monitoring-mock");
});

test("a missing metrics file is reported by the call, with the command that creates it", async () => {
  const missing = new FileMetricSource(join(dir, "none.jsonl"));
  await assert.rejects(missing.stats(), (e) => e instanceof MetricSourceUnavailableError && /npm run generate/.test(e.message) && !e.message.includes(dir));
  const svc = new MetricsService([missing], new Set(["tenant-a"]));
  assert.equal((await svc.describe())[0].unavailable.includes("npm run generate"), true);
  const bad = join(dir, "bad.jsonl");
  writeFileSync(bad, '{"t":"x"}\nnot json\n');
  assert.deepEqual((await new FileMetricSource(bad).stats()).rows, 0); // malformed lines are skipped
});

test("get_service_metrics over stdio: series, MQL for the mock, tenant check, and listed in logs://sources", async () => {
  const env = { ...process.env, LOG_FILE: logFile, LOG_AUDIT_FILE: auditFile, TENANTS_FILE: TENANTS, MCP_LOG_FILE: "off" };
  const client = new Client({ name: "metrics-test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], env, stderr: "ignore" }));
  const call = async (args) => client.callTool({ name: "get_service_metrics", arguments: args });
  try {
    const tool = (await client.listTools()).tools.find((t) => t.name === "get_service_metrics");
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.deepEqual(tool.inputSchema.properties.source.enum, ["metrics-file", "oci-monitoring-mock"]);
    // the generated data ends at END, so ask for a window that ends there
    const args = { service: "webhooks", tenantId: "TENANT-A", from: new Date(END.getTime() - 86_400_000).toISOString(), to: END.toISOString(), step: "1h" };
    const a = JSON.parse((await call(args)).content[0].text);
    const b = JSON.parse((await call({ ...args, source: "oci-monitoring-mock" })).content[0].text);
    assert.equal(a.tenant, "tenant-a"); // case-insensitive
    assert.equal(a.points.length, 24);
    assert.deepEqual(b.points, a.points);
    assert.match(b.nativeQuery[1], /statusClass = "5xx"/);
    assert.ok(a.totals.errors5xx >= 50); // INC-7: tenant-a's webhook 502s
    assert.match((await call({ service: "webhooks", tenantId: "tenant-z" })).content[0].text, /Unknown tenant/);
    const wrongStep = await call({ service: "webhooks", step: "2m" }).catch((e) => e);
    assert.match(String(wrongStep.message ?? wrongStep.content?.[0]?.text), /-32602|Input validation/);
    const sources = JSON.parse((await client.readResource({ uri: "logs://sources" })).contents[0].text);
    assert.deepEqual(sources.metricSources.map((s) => s.name), ["metrics-file", "oci-monitoring-mock"]);
    assert.ok(sources.metricSources[0].services.includes("payments-api"));
  } finally {
    await client.close();
  }
});
