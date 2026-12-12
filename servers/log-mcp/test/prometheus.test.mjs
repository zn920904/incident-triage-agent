// Tests for the Prometheus metric source against test-support/fake-prometheus.mjs (no Docker): the PromQL it sends,
// the same series as the metrics file for every service, tenant scope and step (including a window that ends in the
// middle of a step), errors, and the settings. The data goes through scripts/seed-prometheus.mjs's OpenMetrics writer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PrometheusMetricSource, PromqlError, toPromql } from "../dist/metrics/prometheus.js";
import { FileMetricSource, readMetricFile } from "../dist/metrics/file.js";
import { MetricSourceUnavailableError } from "../dist/metrics/types.js";
import { MetricsService } from "../dist/metrics/service.js";
import { loadConfig } from "../dist/config.js";
import { toOpenMetrics } from "../../../scripts/seed-prometheus.mjs";
import { startFakePrometheus } from "../test-support/fake-prometheus.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const END = new Date("2026-12-12T12:00:00Z");
let dir, file, prom, fake;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "log-mcp-prom-"));
  execFileSync(process.execPath, [join(ROOT, "dist", "generate.js"), "--out", join(dir, "app-logs.jsonl"), "--end", END.toISOString()], { stdio: "pipe" });
  file = new FileMetricSource(join(dir, "metrics.jsonl"));
  fake = await startFakePrometheus(toOpenMetrics(readMetricFile(join(dir, "metrics.jsonl"))));
  prom = new PrometheusMetricSource(fake.url);
});
after(async () => { await fake.close(); rmSync(dir, { recursive: true, force: true }); });

test("each query becomes four PromQL expressions: sums over the step, and histogram_quantile for p95", () => {
  assert.deepEqual(toPromql({ service: "payments-api", tenantId: "tenant-b", from: END, to: END, step: "1h" }), [
    'sum(sum_over_time(triage_http_requests{service="payments-api",tenant="tenant-b"}[1h]))',
    'sum(sum_over_time(triage_http_requests{service="payments-api",tenant="tenant-b",status_class="5xx"}[1h]))',
    'sum(sum_over_time(triage_http_requests{service="payments-api",tenant="tenant-b",status_class="4xx"}[1h]))',
    'histogram_quantile(0.95, sum by (le) (sum_over_time(triage_http_latency_ms{service="payments-api",tenant="tenant-b"}[1h])))',
  ]);
  assert.match(toPromql({ service: "auth", from: END, to: END, step: "15m" })[0], /\{service="auth"\}\[15m\]/);
  for (const bad of ['auth",tenant=~".*', "Auth", "auth}"]) assert.throws(() => toPromql({ service: bad, from: END, to: END, step: "5m" }), PromqlError);
  assert.throws(() => toPromql({ service: "auth", tenantId: 'tenant-a"} or vector(1) #', from: END, to: END, step: "5m" }), PromqlError);
});

test("Prometheus gives the same series as the metrics file for every service, tenant scope and step", async () => {
  const { services, tenants } = await file.stats();
  let compared = 0;
  for (const service of services) {
    for (const tenantId of [undefined, ...tenants]) {
      for (const [step, hours] of [["15m", 24], ["1h", 72], ["3h", 168]]) {
        const q = { service, tenantId, from: new Date(END.getTime() - hours * 3_600_000), to: END, step };
        assert.deepEqual(await prom.query(q), await file.query(q), `${service} ${tenantId ?? "all"} ${step}`);
        compared++;
      }
    }
  }
  assert.equal(compared, services.length * 5 * 3);
});

test("a window that ends inside a step counts only the buckets before its end, like the file", async () => {
  for (const minutes of [7, 37, 55, 60]) { // 60: the end falls on a step boundary
    const to = new Date(END.getTime() - 26 * 3_600_000 + minutes * 60_000);
    const q = { service: "payments-api", from: new Date(to.getTime() - 48 * 3_600_000), to, step: "1h" };
    assert.deepEqual(await prom.query(q), await file.query(q), `end at +${minutes} min`);
  }
  // an end half a second after a bucket starts: the file counts that bucket, so Prometheus must too
  const rows = readMetricFile(join(dir, "metrics.jsonl")).filter((r) => r.service === "payments-api" && r.status5xx > 0);
  const edge = new Date(Date.parse(rows[Math.floor(rows.length / 2)].t) + 500);
  const atEdge = { service: "payments-api", from: new Date(edge.getTime() - 6 * 3_600_000), to: edge, step: "1h" };
  const fromFile = await file.query(atEdge);
  assert.ok(fromFile.at(-1).errors5xx > 0);
  assert.deepEqual(await prom.query(atEdge), fromFile, "end 0.5 s after a bucket start");
  const before = fake.requests.length;
  await prom.query({ service: "webhooks", from: new Date(END.getTime() - 3 * 3_600_000), to: new Date(END.getTime() - 20 * 60_000), step: "1h" });
  const sent = fake.requests.slice(before);
  assert.equal(sent.filter((r) => r.path === "/api/v1/query").length, 4); // the cut step: one instant query per expression
  assert.ok(sent.filter((r) => r.path === "/api/v1/query").every((r) => /\[2400000ms\]/.test(r.query))); // 40 minutes of the last step
  assert.ok(fake.requests.every((r) => r.method === "GET"));
});

test("stats list the services and tenants; correlate and get_service_metrics work over Prometheus", async () => {
  const st = await prom.stats();
  assert.deepEqual(st.services, (await file.stats()).services);
  assert.deepEqual(st.tenants, ["tenant-a", "tenant-b", "tenant-c", "tenant-d"]);
  assert.equal(st.newest, (await file.stats()).newest);
  assert.equal(st.oldest, (await file.stats()).oldest);
  const svc = new MetricsService([prom, file], new Set(st.tenants));
  const w = { from: new Date(END.getTime() - 72 * 3_600_000), to: END };
  const a = await svc.serviceMetrics({ service: "payments-api", window: w });
  const b = await svc.serviceMetrics({ service: "payments-api", window: w, source: "metrics-file" });
  assert.equal(a.source, "prometheus");
  assert.deepEqual(a.points, b.points);
  assert.match(a.nativeQuery[3], /^histogram_quantile/);
});

test("an unreachable or refusing Prometheus is reported with the fix, never with a stack trace", async () => {
  const down = new PrometheusMetricSource("http://127.0.0.1:1");
  await assert.rejects(down.stats(), (e) => e instanceof MetricSourceUnavailableError && /docker compose up -d prometheus/.test(e.message) && /seed-prometheus/.test(e.message));
  const refusing = new PrometheusMetricSource("http://127.0.0.1:9", async () => new Response(JSON.stringify({ status: "error", errorType: "bad_data", error: "parse error" }), { status: 400 }));
  await assert.rejects(refusing.query({ service: "auth", from: new Date(END.getTime() - 3_600_000), to: END, step: "5m" }), /refused the query \(400\): parse error/);
  const html = new PrometheusMetricSource("http://127.0.0.1:9", async () => new Response("<html>", { status: 502 }));
  await assert.rejects(html.stats(), /answered 502 without JSON/);
});

test("settings: Prometheus is added by PROMETHEUS_URL or METRICS_SOURCE, never with credentials in the URL", () => {
  assert.deepEqual(loadConfig({}).metrics, { default: "file" });
  assert.deepEqual(loadConfig({ PROMETHEUS_URL: "http://127.0.0.1:9090/" }).metrics, { default: "file", prometheusUrl: "http://127.0.0.1:9090" });
  assert.deepEqual(loadConfig({ METRICS_SOURCE: "prometheus" }).metrics, { default: "prometheus", prometheusUrl: "http://127.0.0.1:9090" });
  assert.throws(() => loadConfig({ PROMETHEUS_URL: "http://admin:pw@127.0.0.1:9090" }), /must not contain credentials/);
  assert.throws(() => loadConfig({ METRICS_SOURCE: "datadog" }), /file, oci or prometheus/);
  assert.throws(() => new PrometheusMetricSource("ftp://x"), /http:\/\/ or https:\/\//);
});
