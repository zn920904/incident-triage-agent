// Builds one benchmark incident's data: 7 days of normal traffic for the four tenants, the incident's failures,
// their upstream hops, and the deploy history. Deterministic: the case id seeds the random numbers, and failures
// are spread evenly (with jitter) between their start and end, so a time window always holds the same count.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The metrics are counted the way log-mcp's generator counts them (needs npm run setup)
const { deriveMetricRows } = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "servers", "log-mcp", "dist", "metrics", "types.js")).href);

const HOUR = 3_600_000;
export const TENANTS = ["tenant-a", "tenant-b", "tenant-c", "tenant-d"];
const NORMAL = [
  ["public-api", "GET", "/v1/projects"],
  ["public-api", "POST", "/v1/tasks"],
  ["webhooks", "POST", "/v1/webhooks/deliver"],
  ["payments-api", "POST", "/v1/payments"],
  ["auth", "POST", "/login"],
  ["reporting", "GET", "/v1/reports/export.csv"],
  ["search", "GET", "/v1/search"],
];

function prng(text) {
  let seed = 0;
  for (const ch of text) seed = (Math.imul(seed, 31) + ch.charCodeAt(0)) | 0;
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// failure: { service, tenants, count (per tenant), startHoursAgo, endHoursAgo, level, status?, errorCode?,
//   latencyMs?, upstream? (string, "{tenant}" allowed), method?, route?, message (template), hop? (service),
//   stack? (a Java-style stack trace written on every record of the failure) }
// Template fields: {tenant} {i} {evt} {n} (a number 100..999) {host} (the upstream).
// deploy: { service, hoursAgo, version, previousVersion?, status? }
export function buildCase(c, dir, end = new Date()) {
  const rand = prng(c.id);
  const id = (prefix) => `${prefix}_${Math.floor(rand() * 36 ** 8).toString(36).padStart(8, "a")}`;
  const at = (hoursAgo) => new Date(end.getTime() - hoursAgo * HOUR);
  const records = [];
  for (let h = 0; h < 7 * 24; h++) {
    for (const tenant of TENANTS) {
      for (let i = 0; i < 10; i++) {
        const [service, method, route] = NORMAL[Math.floor(rand() * NORMAL.length)];
        const ts = new Date(end.getTime() - 7 * 24 * HOUR + h * HOUR + rand() * HOUR);
        records.push({ requestId: id("req"), timestamp: ts.toISOString(), tenant_id: tenant, service, level: "info", method, route, status: 200, latencyMs: Math.round(40 + rand() * 260), message: `${method} ${route} 200` });
      }
    }
  }
  for (const f of c.failures) {
    for (const tenant of f.tenants) {
      const span = f.startHoursAgo - f.endHoursAgo;
      for (let i = 0; i < f.count; i++) {
        const slot = span / f.count;
        const hoursAgo = f.startHoursAgo - slot * i - slot * (0.25 + rand() * 0.5); // evenly spread, jittered inside its slot
        const host = f.upstream?.replace("{tenant}", tenant);
        const fill = (t) => t.replaceAll("{tenant}", tenant).replaceAll("{i}", String(i)).replaceAll("{evt}", id("evt")).replaceAll("{n}", String(100 + Math.floor(rand() * 900))).replaceAll("{host}", host ?? "");
        const r = {
          requestId: id("req"), timestamp: at(hoursAgo).toISOString(), tenant_id: tenant, service: f.service, level: f.level,
          ...(f.method ? { method: f.method } : {}), ...(f.route ? { route: f.route } : {}),
          ...(f.status !== undefined ? { status: f.status } : {}), ...(f.errorCode ? { errorCode: f.errorCode } : {}),
          ...(f.latencyMs !== undefined ? { latencyMs: f.latencyMs } : {}), ...(host ? { upstream: host } : {}),
          message: fill(f.message),
          ...(f.stack ? { stackTrace: f.stack } : {}),
        };
        records.push(r);
        if (f.hop) {
          records.push({ requestId: r.requestId, timestamp: new Date(Date.parse(r.timestamp) - (f.latencyMs ?? 0) - 5).toISOString(), tenant_id: tenant, service: f.hop, level: "debug", ...(f.method ? { method: f.method } : {}), ...(f.route ? { route: f.route } : {}), message: `${f.method ?? "call"} ${f.route ?? ""} forwarded to ${f.service}`.replace("  ", " ") });
        }
      }
    }
  }
  records.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const deploys = (c.deploys ?? []).map((d) => ({ timestamp: at(d.hoursAgo).toISOString(), service: d.service, version: d.version, previousVersion: d.previousVersion ?? "v0", status: d.status ?? "succeeded", summary: d.summary ?? `Deploy ${d.version}` }));
  mkdirSync(dir, { recursive: true });
  const logFile = join(dir, "app-logs.jsonl");
  const deployFile = join(dir, "deploys.jsonl");
  const metricsFile = join(dir, "metrics.jsonl");
  writeFileSync(logFile, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(metricsFile, deriveMetricRows(records).map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(deployFile, deploys.map((d) => JSON.stringify(d)).join("\n") + (deploys.length ? "\n" : ""));
  return { logFile, deployFile, metricsFile, records: records.length };
}
