// Generates synthetic multi-tenant logs for the last 7 days, ending now.
// Scenarios mirror the Jira incidents INC-4..9; error codes match docs-mcp's runbooks.
// Messages deliberately contain fake PII (.example emails, documentation IP ranges, test card numbers,
// fake tokens) so the masking can be tested. Nothing here is real customer data.
// Also writes the deploy history (deploys.jsonl next to the log file, or --deploys-out <file>) and the L7 metrics
// counted from the same requests (metrics.jsonl next to the log file, or --metrics-out <file>).
// Usage: npm run generate [-- --out <file>] [-- --end <ISO time>]
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "./config.js";
import type { LogRecord } from "./sources/types.js";
import type { DeployRecord } from "./deploys.js";
import { deriveMetricRows } from "./metrics/types.js";

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const out = arg("out") ?? loadConfig().logFile;
const end = arg("end") ? new Date(arg("end")!) : new Date();

// Small seeded PRNG (mulberry32): same end time -> same file
let seed = 42;
const rand = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
const id = (prefix: string) => `${prefix}_${Math.floor(rand() * 36 ** 8).toString(36).padStart(8, "a")}`;

const HOUR = 3_600_000;
const t0 = end.getTime() - 7 * 24 * HOUR;
const at = (msAgo: number) => new Date(end.getTime() - msAgo).toISOString();
const records: LogRecord[] = [];
const add = (r: Omit<LogRecord, "requestId"> & { requestId?: string }) => records.push({ requestId: id("req"), ...r } as LogRecord);

const TENANTS = ["tenant-a", "tenant-b", "tenant-c", "tenant-d"];
const NORMAL: [string, string, string][] = [ // service, method, route
  ["public-api", "GET", "/v1/projects"],
  ["public-api", "POST", "/v1/tasks"],
  ["webhooks", "POST", "/v1/webhooks/deliver"],
  ["payments-api", "POST", "/v1/payments"],
  ["auth", "POST", "/login"],
  ["reporting", "GET", "/v1/reports/export.csv"],
  ["search", "GET", "/v1/search"],
];

// Baseline: about 10 successful requests per tenant per hour
for (let h = 0; h < 7 * 24; h++) {
  for (const tenant of TENANTS) {
    for (let i = 0; i < 10; i++) {
      const [service, method, route] = pick(NORMAL);
      const ts = new Date(t0 + h * HOUR + rand() * HOUR).toISOString();
      add({ timestamp: ts, tenant_id: tenant, service, level: "info", method, route, status: 200, latencyMs: Math.round(40 + rand() * 260), message: `${method} ${route} 200` });
    }
  }
}

// INC-7: tenant-a webhook deliveries fail with 502 for the last 6 hours (customer endpoint or proxy)
for (let i = 0; i < 60; i++) {
  add({ timestamp: at(rand() * 6 * HOUR), tenant_id: "tenant-a", service: "webhooks", level: "error", method: "POST", route: "/v1/webhooks/deliver", status: 502, errorCode: "502", latencyMs: Math.round(800 + rand() * 1200), upstream: "hooks.acme-corp.example", clientIp: "203.0.113.42",
    message: `Delivery ${id("evt")} to https://hooks.acme-corp.example/events failed: upstream connect error or disconnect/reset before headers (502). Endpoint owner ops@acme-corp.example, source 203.0.113.42, attempt ${1 + Math.floor(rand() * 5)}/5` });
}

// INC-4: tenant-a login timeouts (504 after 30 s) over the last day
for (let i = 0; i < 20; i++) {
  add({ timestamp: at(rand() * 24 * HOUR), tenant_id: "tenant-a", service: "auth", level: "error", method: "POST", route: "/login", status: 504, errorCode: "504", latencyMs: 30_000, userEmail: `user${i}@tenant-a.example`, clientIp: `198.51.100.${10 + i}`,
    message: `auth_callback_timeout after 30000ms for user${i}@tenant-a.example from 198.51.100.${10 + i}; Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyJHtpfSJ9.c2lnbmF0dXJlLXRlc3Q` });
}

// The payments-api v2.3 client times out against the provider; the platform's own code throws, so each 500 carries
// a stack trace (no random numbers, so the records keep every other field exactly as before)
const PROVIDER_TIMEOUT_STACK = [
  "com.example.payments.provider.ProviderTimeoutException: provider call exceeded 5000 ms",
  "\tat com.example.payments.provider.V4Client.charge(V4Client.java:212)",
  "\tat com.example.payments.ChargeService.capture(ChargeService.java:88)",
  "\tat com.example.payments.api.PaymentsController.create(PaymentsController.java:41)",
  "\tat org.springframework.web.servlet.FrameworkServlet.service(FrameworkServlet.java:883)",
].join("\n");

// INC-5: payments 500 for all tenants since a deploy two days ago (~5% of payments)
for (const tenant of TENANTS) {
  for (let i = 0; i < 12; i++) {
    add({ timestamp: at(rand() * 48 * HOUR), tenant_id: tenant, service: "payments-api", level: "error", method: "POST", route: "/v1/payments", status: 500, errorCode: "500", latencyMs: Math.round(5000 + rand() * 3000),
      message: `ProviderTimeout charging card 4242 4242 4242 4242 for billing@${tenant}.example (api_key=sk_live_51Hx${id("k").slice(2)}) after deploy v2.3`, stackTrace: PROVIDER_TIMEOUT_STACK });
  }
}

// INC-6: tenant-b search reindex stopped early (warnings, no HTTP status)
for (let i = 0; i < 8; i++) {
  add({ timestamp: at(rand() * 5 * 24 * HOUR), tenant_id: "tenant-b", service: "search", level: "warn", message: `reindex job products-v7 stopped at 62% (1240000 of 2000000 docs); alias still points to products-v6` });
}

// INC-8: tenant-c CSV exports time out (504) over the last 3 days
for (let i = 0; i < 30; i++) {
  add({ timestamp: at(rand() * 72 * HOUR), tenant_id: "tenant-c", service: "reporting", level: "error", method: "GET", route: "/v1/reports/export.csv", status: 504, errorCode: "504", latencyMs: 60_000, userEmail: "finance@tenant-c.example",
    message: `CSV export of ${200 + Math.floor(rand() * 300)}000 rows exceeded the 60s request limit; requested by finance@tenant-c.example` });
}

// tenant-c also hits the API rate limit now and then (ERR-429)
for (let i = 0; i < 15; i++) {
  add({ timestamp: at(rand() * 48 * HOUR), tenant_id: "tenant-c", service: "public-api", level: "warn", method: "GET", route: "/v1/projects", status: 429, errorCode: "ERR-429", clientIp: "198.51.100.7",
    message: `Rate limit exceeded (600/min) for key tf_live_${id("x").slice(2)}9Z from 198.51.100.7; Retry-After 12` });
}

// INC-9: tenant-d webhook deliveries delayed by a queue backlog over the last 12 hours
for (let i = 0; i < 24; i++) {
  add({ timestamp: at(rand() * 12 * HOUR), tenant_id: "tenant-d", service: "delivery-queue", level: "warn", message: `delivery_queue_depth=${12000 + Math.floor(rand() * 4000)} oldest_message_age=${600 + Math.floor(rand() * 400)}s; slow endpoint holding worker slots` });
  add({ timestamp: at(rand() * 12 * HOUR), tenant_id: "tenant-d", service: "webhooks", level: "warn", method: "POST", route: "/v1/webhooks/deliver", status: 200, latencyMs: Math.round(600_000 + rand() * 300_000), message: `Delivered ${id("evt")} after ${10 + Math.floor(rand() * 5)}m delay` });
}

// Upstream hops: the service that received each failing request and passed it on logs a debug line with the
// same requestId, a little before the failure (by the failing call's latency). Debug, with no HTTP status, so
// error counts, groups and rankings are unchanged; correlate_request uses these to show the path.
// A separate PRNG, so the records above stay exactly what they were before hops existed.
let hopSeed = 7;
const hopRand = () => { hopSeed |= 0; hopSeed = (hopSeed + 0x6d2b79f5) | 0; let t = Math.imul(hopSeed ^ (hopSeed >>> 15), 1 | hopSeed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const hopFor = (r: LogRecord): LogRecord | undefined => {
  const before = (extraMs: number) => new Date(Date.parse(r.timestamp) - (r.latencyMs ?? 0) - extraMs).toISOString();
  const hop = (service: string, message: string): LogRecord => ({
    requestId: r.requestId, timestamp: before(2 + Math.floor(hopRand() * 40)), tenant_id: r.tenant_id, service, level: "debug",
    ...(r.method ? { method: r.method } : {}), ...(r.route ? { route: r.route } : {}), message,
  });
  if (r.service === "webhooks" && r.status === 502) {
    const evt = /Delivery (evt_[a-z0-9]+)/.exec(r.message)?.[1] ?? "event";
    const attempt = /attempt (\d+\/\d+)/.exec(r.message)?.[1] ?? "1/5";
    return hop("delivery-queue", `Dequeued ${evt} for delivery, attempt ${attempt}`);
  }
  if (r.status !== undefined && r.status >= 500 && ["auth", "payments-api", "reporting"].includes(r.service)) {
    return hop("public-api", `${r.method} ${r.route} forwarded to ${r.service}`);
  }
  return undefined;
};
for (const r of [...records]) {
  const h = hopFor(r);
  if (h) records.push(h);
}

records.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
process.stderr.write(`Wrote ${records.length} log records (${at(7 * 24 * HOUR)} .. ${end.toISOString()}) to ${out}\n`);

// L7 metrics, counted from the same requests as an exporter in each service would: 5-minute buckets per service
// and tenant with status classes and a latency histogram. Derived after the logs, so the logs are unchanged.
const metricsOut = arg("metrics-out") ?? join(dirname(out), "metrics.jsonl");
const metricRows = deriveMetricRows(records);
writeFileSync(metricsOut, metricRows.map((r) => JSON.stringify(r)).join("\n") + "\n");
process.stderr.write(`Wrote ${metricRows.length} metric buckets to ${metricsOut}\n`);

// Deploy history. Fixed offsets, no random numbers, so the log records above stay exactly as before.
// payments-api v2.3 lands just before INC-5's 500s begin (they start within the last 48 hours);
// the others are deploys with no errors after them, so a deploy near an incident is not proof on its own.
const deployOut = arg("deploys-out") ?? join(dirname(out), "deploys.jsonl");
const deploys: DeployRecord[] = [
  { timestamp: at(150 * HOUR), service: "auth", version: "v3.4", previousVersion: "v3.3", status: "succeeded", summary: "Rotate the session signing key on a schedule" },
  { timestamp: at(120 * HOUR), service: "webhooks", version: "v1.8", previousVersion: "v1.7", status: "succeeded", summary: "Log the upstream status on every delivery attempt" },
  { timestamp: at(96 * HOUR), service: "edge-gateway", version: "v5.12", previousVersion: "v5.11", status: "succeeded", summary: "Raise the idle connection timeout from 60s to 75s" },
  { timestamp: at(48 * HOUR + 20 * 60_000), service: "payments-api", version: "v2.3", previousVersion: "v2.2", status: "succeeded", summary: "Switch to the payment provider's v4 client with a 5s request timeout" },
  { timestamp: at(30 * HOUR), service: "public-api", version: "v7.3", previousVersion: "v7.2", status: "rolled_back", summary: "Paginate /v1/projects by cursor (rolled back after a failed smoke test)" },
  { timestamp: at(6 * HOUR), service: "search", version: "v4.1", previousVersion: "v4.0", status: "succeeded", summary: "Show the reindex progress in the admin panel" },
];
writeFileSync(deployOut, deploys.map((d) => JSON.stringify(d)).join("\n") + "\n");
process.stderr.write(`Wrote ${deploys.length} deploy records to ${deployOut}\n`);
