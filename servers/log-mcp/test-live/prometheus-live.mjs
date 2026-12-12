// Live checks against the real Prometheus from docker-compose.yml, after scripts/seed-prometheus.mjs has loaded
// data/generated/metrics.jsonl. Not part of npm test (that one needs no Docker). Run with:
//   npm run test:live:prometheus      (reads servers/log-mcp/.env, which must set PROMETHEUS_URL)
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { PrometheusMetricSource } from "../dist/metrics/prometheus.js";
import { FileMetricSource } from "../dist/metrics/file.js";
import { MetricsService } from "../dist/metrics/service.js";
import { correlateMetrics } from "../dist/correlate.js";
import { LogService, loadTenants } from "../dist/logs.js";
import { JsonlLogSource } from "../dist/sources/jsonl.js";
import { DeployHistory } from "../dist/deploys.js";
import { loadConfig } from "../dist/config.js";

const cfg = loadConfig();
let prom, file, url;
before(() => {
  assert.ok(cfg.metrics.prometheusUrl, "set PROMETHEUS_URL=http://127.0.0.1:9090 in servers/log-mcp/.env");
  url = cfg.metrics.prometheusUrl;
  prom = new PrometheusMetricSource(url);
  file = new FileMetricSource(cfg.metricsFile);
});

test("Prometheus holds the generated file: the same services, tenants and time range (re-run npm run seed-prometheus after npm run generate)", async () => {
  const [p, f] = [await prom.stats(), await file.stats()];
  assert.deepEqual([p.services, p.tenants, p.oldest, p.newest], [f.services, f.tenants, f.oldest, f.newest]);
});

test("every service, tenant scope and step gives the same series as the file, including a window that ends inside a step", async () => {
  const { services, tenants, newest } = await file.stats();
  const end = new Date(Date.parse(newest) + 5 * 60_000); // just after the newest bucket
  let compared = 0;
  for (const service of services) {
    for (const tenantId of [undefined, ...tenants]) {
      for (const [step, hours] of [["5m", 6], ["15m", 24], ["1h", 72], ["3h", 168]]) {
        const q = { service, tenantId, from: new Date(end.getTime() - hours * 3_600_000), to: end, step };
        assert.deepEqual(await prom.query(q), await file.query(q), `${service} ${tenantId ?? "all"} ${step}`);
        compared++;
      }
    }
    const cut = { service, from: new Date(end.getTime() - 30 * 3_600_000), to: new Date(end.getTime() - 7 * 3_600_000 - 23 * 60_000), step: "1h" };
    assert.deepEqual(await prom.query(cut), await file.query(cut), `${service} cut`);
  }
  assert.ok(compared >= 6 * 5 * 4);
});

test("correlate_metrics reaches the same verdict from Prometheus as from the file", async () => {
  const tenants = loadTenants(cfg.tenantsFile);
  const logs = new LogService([new JsonlLogSource(cfg.logFile)], tenants);
  const deploys = DeployHistory.fromFile(cfg.deployFile);
  const metrics = new MetricsService([prom, file], new Set(tenants.map((t) => t.id)));
  const to = new Date(Date.parse((await file.stats()).newest) + 5 * 60_000);
  for (const service of ["payments-api", "webhooks", "reporting"]) {
    const a = await correlateMetrics({ logs, metrics, deploys }, { service, to, metricSource: "prometheus" });
    const b = await correlateMetrics({ logs, metrics, deploys }, { service, to, metricSource: "metrics-file" });
    const same = (r) => JSON.parse(JSON.stringify({ ...r, sources: undefined }).replaceAll("prometheus", "metrics-file"));
    assert.deepEqual(same(a), same(b), service);
  }
});

test("Prometheus is read-only for clients: no admin API, no remote write", async () => {
  const del = await fetch(`${url}/api/v1/admin/tsdb/delete_series?match[]=triage_http_requests`, { method: "POST" });
  assert.ok(!del.ok, `delete_series answered ${del.status}`);
  const write = await fetch(`${url}/api/v1/write`, { method: "POST", body: "" });
  assert.equal(write.status, 404);
  assert.equal((await fetch(`${url}/-/quit`, { method: "POST" })).ok, false); // the lifecycle API is off too
});
