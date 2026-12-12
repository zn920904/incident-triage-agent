#!/usr/bin/env node
// Loads the generated L7 metrics into the local Prometheus (docker compose service "prometheus").
// Steps: write the metrics as OpenMetrics text, stop Prometheus, empty its data and backfill blocks with promtool
// (shipped in the Prometheus image), start it again, wait until it is ready, then check that it holds the same
// request count as the file and that its admin API is off.
//   npm run seed-prometheus            (after npm run setup and docker compose up -d prometheus)
// The data is replaced, never merged: the metrics are generated relative to now, so an older copy would
// overlap the new one.
//
// Series, one sample per 5-minute bucket, at the bucket start + 1 s (so a range [t-step, t] never sees a sample
// on its edge):
//   triage_http_requests{service, tenant, status_class}   requests in the bucket (only buckets with requests)
//   triage_http_latency_ms{service, tenant, le}           requests in the bucket at or under le ms, cumulative
//                                                         over le, every bound written (zeros too), "+Inf" last
// Gauges of per-bucket counts rather than counters: sum_over_time over a step gives the exact count, where
// increase() on a counter would extrapolate.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Must match LATENCY_BOUNDS_MS in servers/log-mcp/src/metrics/types.ts (a test checks it)
export const LATENCY_BOUNDS_MS = [50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 300_000, 900_000];
const SAFE = /^[a-z0-9][a-z0-9-]*$/; // label values come from the generator; anything else is refused, not escaped

export function toOpenMetrics(rows) {
  const requests = new Map(); // series key -> lines, in time order
  const latency = new Map();
  const add = (map, key, line) => { const list = map.get(key) ?? []; list.push(line); map.set(key, list); };
  for (const r of [...rows].sort((a, b) => a.t.localeCompare(b.t))) {
    if (!SAFE.test(r.service) || !SAFE.test(r.tenant_id)) throw new Error(`refusing a label value in row ${JSON.stringify(r.t)}: ${r.service} / ${r.tenant_id}`);
    if (r.latency.length !== LATENCY_BOUNDS_MS.length + 1) throw new Error(`row ${r.t}: expected ${LATENCY_BOUNDS_MS.length + 1} latency buckets`);
    const ts = Math.floor(Date.parse(r.t) / 1000) + 1;
    const base = `service="${r.service}",tenant="${r.tenant_id}"`;
    for (const [cls, n] of [["2xx", r.status2xx], ["4xx", r.status4xx], ["5xx", r.status5xx]]) {
      if (n > 0) add(requests, `${base},status_class="${cls}"`, `triage_http_requests{${base},status_class="${cls}"} ${n} ${ts}`);
    }
    if (r.requests === 0) continue;
    let cum = 0;
    for (let i = 0; i <= LATENCY_BOUNDS_MS.length; i++) {
      cum += r.latency[i];
      const le = i < LATENCY_BOUNDS_MS.length ? String(LATENCY_BOUNDS_MS[i]) : "+Inf";
      add(latency, `${base},le="${le}"`, `triage_http_latency_ms{${base},le="${le}"} ${cum} ${ts}`);
    }
  }
  return [
    "# TYPE triage_http_requests gauge",
    "# HELP triage_http_requests Requests in each 5-minute bucket by status class.",
    ...[...requests.values()].flat(),
    "# TYPE triage_http_latency_ms gauge",
    "# HELP triage_http_latency_ms Requests in each 5-minute bucket at or under le milliseconds.",
    ...[...latency.values()].flat(),
    "# EOF",
    "",
  ].join("\n");
}

export function readRows(path) {
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

// ── the docker steps (not run by the tests) ─────────────────────
function compose(args, opts = {}) {
  const r = spawnSync("docker", ["compose", ...args], { cwd: REPO, stdio: opts.quiet ? "pipe" : "inherit", encoding: "utf8" });
  if (r.status !== 0) throw new Error(`docker compose ${args.join(" ")} failed${r.stderr ? `: ${r.stderr.trim().split("\n").at(-1)}` : ""}`);
  return r;
}

async function waitReady(url, ms = 90_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { if ((await fetch(`${url}/-/ready`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Prometheus at ${url} did not become ready in ${ms / 1000} s`);
}

async function main() {
  const file = resolve(process.env.METRICS_FILE?.trim() || join(REPO, "data", "generated", "metrics.jsonl"));
  const url = (process.env.PROMETHEUS_URL?.trim() || "http://127.0.0.1:9090").replace(/\/+$/, "");
  if (!existsSync(file)) throw new Error(`${file} not found. Run "npm run setup" first.`);
  const rows = readRows(file);
  const importDir = join(REPO, "data", "generated", "prometheus-import");
  mkdirSync(importDir, { recursive: true });
  writeFileSync(join(importDir, "metrics.om"), toOpenMetrics(rows));
  const expected = rows.reduce((n, r) => n + r.requests, 0);
  console.log(`seeding ${rows.length} metric buckets (${expected} requests) from ${file} into ${url}`);

  compose(["stop", "prometheus"]);
  // promtool writes blocks straight into the (emptied) data directory; the service's volumes are mounted
  compose(["run", "--rm", "--no-deps", "--entrypoint", "/bin/sh", "prometheus", "-c",
    "rm -rf /prometheus/* && promtool tsdb create-blocks-from openmetrics /import/metrics.om /prometheus >/dev/null && echo blocks written"]);
  compose(["up", "-d", "prometheus"]);
  await waitReady(url);
  console.log("prometheus: ready");

  // the same total as the file, over a window that covers all of it
  const q = new URL(`${url}/api/v1/query`);
  q.searchParams.set("query", "sum(sum_over_time(triage_http_requests[10d]))");
  const res = await (await fetch(q)).json();
  const got = Number(res?.data?.result?.[0]?.value?.[1] ?? NaN);
  if (got !== expected) throw new Error(`Prometheus holds ${got} requests, the file ${expected}`);
  console.log(`ok: Prometheus counts ${got} requests, the same as the file`);
  // the admin API is off: a client cannot delete series
  const del = await fetch(`${url}/api/v1/admin/tsdb/delete_series?match[]=triage_http_requests`, { method: "POST" });
  if (del.ok) throw new Error("the admin API answered: start Prometheus without --web.enable-admin-api");
  console.log(`ok: admin API is off (delete_series answered ${del.status})`);
  // an enabled receiver would answer an empty body with 400, which is not a proof of "off": require 404
  const write = await fetch(`${url}/api/v1/write`, { method: "POST", body: "" });
  if (write.status !== 404) throw new Error(`the remote-write endpoint answered ${write.status}, not 404: start Prometheus without --web.enable-remote-write-receiver`);
  console.log(`ok: remote write is off (answered ${write.status})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`seed-prometheus: ${err.message}`);
    process.exit(1);
  });
}
