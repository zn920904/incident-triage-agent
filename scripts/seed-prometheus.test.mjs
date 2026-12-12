// Tests for scripts/seed-prometheus.mjs's OpenMetrics writer (the docker steps are checked by
// servers/log-mcp/test-live/prometheus-live.mjs against a running Prometheus).
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { LATENCY_BOUNDS_MS, toOpenMetrics } from "./seed-prometheus.mjs";

const row = (o = {}) => ({ t: "2026-12-12T10:05:00.000Z", service: "webhooks", tenant_id: "tenant-a", requests: 3, status2xx: 2, status4xx: 0, status5xx: 1, latency: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1], ...o });

test("the latency bounds match log-mcp's", async () => {
  const types = await import(resolve(import.meta.dirname, "..", "servers", "log-mcp", "dist", "metrics", "types.js"));
  assert.deepEqual(LATENCY_BOUNDS_MS, [...types.LATENCY_BOUNDS_MS]);
});

test("one sample per bucket at its start + 1 s; status classes with requests only; le cumulative, every bound", () => {
  const text = toOpenMetrics([row(), row({ t: "2026-12-12T10:00:00.000Z", requests: 1, status2xx: 1, status5xx: 0, latency: [1, ...new Array(12).fill(0)] })]);
  const lines = text.trim().split("\n");
  assert.equal(lines.at(-1), "# EOF");
  const ts = Date.parse("2026-12-12T10:05:00.000Z") / 1000 + 1;
  assert.ok(lines.includes(`triage_http_requests{service="webhooks",tenant="tenant-a",status_class="5xx"} 1 ${ts}`));
  assert.ok(!lines.some((l) => l.includes('status_class="4xx"'))); // no 4xx in either bucket
  const latency = lines.filter((l) => l.startsWith("triage_http_latency_ms") && l.endsWith(` ${ts}`));
  assert.equal(latency.length, 13); // twelve bounds and +Inf, zeros included
  assert.deepEqual(latency.map((l) => Number(l.split(" ")[1])), [1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 3]);
  assert.match(latency.at(-1), /le="\+Inf"\} 3 /); // +Inf is the request count
  // a family's lines are together, each series in time order
  const families = lines.filter((l) => l.startsWith("# TYPE")).map((l) => l.split(" ")[2]);
  assert.deepEqual(families, ["triage_http_requests", "triage_http_latency_ms"]);
  const twoXx = lines.filter((l) => l.includes('status_class="2xx"')).map((l) => Number(l.split(" ")[2]));
  assert.deepEqual(twoXx, [...twoXx].sort((a, b) => a - b));
});

test("label values outside the generator's shape are refused, not escaped", () => {
  assert.throws(() => toOpenMetrics([row({ tenant_id: 'tenant-a",x="y' })]), /refusing a label value/);
  assert.throws(() => toOpenMetrics([row({ service: "Web Hooks" })]), /refusing a label value/);
  assert.throws(() => toOpenMetrics([row({ latency: [1, 2] })]), /13 latency buckets/);
});
