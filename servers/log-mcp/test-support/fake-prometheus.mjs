// A small stand-in for the parts of the Prometheus HTTP API that log-mcp uses (/api/v1/query, /api/v1/query_range),
// for tests without Docker. It loads OpenMetrics text (as written by scripts/seed-prometheus.mjs) and evaluates
// only the expression shapes log-mcp sends, with Prometheus 3's semantics: a range [R] at time T holds the samples
// in (T-R, T]; sum() of nothing is no result; histogram_quantile is written out here independently of log-mcp's own
// version. It is not Prometheus: test-live/prometheus-live.mjs checks the real one.
import { createServer } from "node:http";

const DUR = /^(\d+)(ms|s|m|h|d)$/;
const toMs = (d) => { const m = DUR.exec(d); if (!m) throw new Error(`bad duration ${d}`); return Number(m[1]) * { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2]]; };

export function parseOpenMetrics(text) {
  const series = []; // { name, labels, samples: [[tsMs, value]] }
  const byKey = new Map();
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const m = /^([a-z_]+)\{([^}]*)\} (\S+) (\d+(?:\.\d+)?)$/.exec(line);
    if (!m) throw new Error(`fake-prometheus: cannot parse ${line}`);
    const [, name, body, value, ts] = m;
    const labels = Object.fromEntries(body.split(",").map((kv) => { const [k, v] = kv.split("="); return [k, JSON.parse(v)]; }));
    const key = `${name}{${body}}`;
    let s = byKey.get(key);
    if (!s) { s = { name, labels, samples: [] }; byKey.set(key, s); series.push(s); }
    s.samples.push([Number(ts) * 1000, Number(value)]);
  }
  return series;
}

// Prometheus's bucketQuantile: buckets sorted by le, the first whose cumulative count reaches the rank, linear
// inside it, lower bound 0 for the first bucket, the second-highest bound when the rank lands in +Inf.
function bucketQuantile(q, buckets) {
  buckets.sort((a, b) => a.le - b.le);
  const total = buckets[buckets.length - 1].count;
  if (total === 0) return NaN;
  const rank = q * total;
  let b = buckets.findIndex((x) => x.count >= rank);
  if (b === buckets.length - 1) return buckets[buckets.length - 2].le;
  if (b === 0 && buckets[0].le <= 0) return buckets[0].le;
  let start = 0, countBefore = 0;
  if (b > 0) { start = buckets[b - 1].le; countBefore = buckets[b - 1].count; }
  return start + (buckets[b].le - start) * ((rank - countBefore) / (buckets[b].count - countBefore));
}

export function evaluate(series, expr, tMs) {
  const sel = /sum_over_time\(([a-z_]+)\{([^}]*)\}\[([0-9a-z]+)\]\)/.exec(expr);
  if (!sel) throw new Error(`fake-prometheus: unsupported expression ${expr}`);
  const [, name, body, dur] = sel;
  const want = Object.fromEntries(body.split(",").filter(Boolean).map((kv) => { const [k, v] = kv.split("="); return [k, JSON.parse(v)]; }));
  const from = tMs - toMs(dur);
  const hit = series.filter((s) => s.name === name && Object.entries(want).every(([k, v]) => s.labels[k] === v));
  const sumOver = (s) => s.samples.filter(([ts]) => ts > from && ts <= tMs).reduce((n, [, v]) => n + v, 0);
  const present = (s) => s.samples.some(([ts]) => ts > from && ts <= tMs);
  if (expr.startsWith("sum(sum_over_time(")) {
    const live = hit.filter(present);
    return live.length ? live.reduce((n, s) => n + sumOver(s), 0) : undefined;
  }
  if (expr.startsWith("histogram_quantile(0.95, sum by (le) (")) {
    const byLe = new Map();
    for (const s of hit.filter(present)) byLe.set(s.labels.le, (byLe.get(s.labels.le) ?? 0) + sumOver(s));
    if (!byLe.size) return undefined;
    return bucketQuantile(0.95, [...byLe].map(([le, count]) => ({ le: le === "+Inf" ? Infinity : Number(le), count })));
  }
  throw new Error(`fake-prometheus: unsupported expression ${expr}`);
}

export async function startFakePrometheus(openMetricsText) {
  const series = parseOpenMetrics(openMetricsText);
  const requests = [];
  const fmt = (v) => (Number.isNaN(v) ? "NaN" : String(v));
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    requests.push({ method: req.method, path: url.pathname, query: url.searchParams.get("query") });
    const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    try {
      if (req.method !== "GET") return send(405, { status: "error", error: "method not allowed" });
      const q = url.searchParams.get("query");
      if (url.pathname === "/api/v1/query_range") {
        const start = Number(url.searchParams.get("start")) * 1000, end = Number(url.searchParams.get("end")) * 1000, step = Number(url.searchParams.get("step")) * 1000;
        const values = [];
        for (let t = start; t <= end; t += step) { const v = evaluate(series, q, t); if (v !== undefined) values.push([t / 1000, fmt(v)]); }
        return send(200, { status: "success", data: { resultType: "matrix", result: values.length ? [{ metric: {}, values }] : [] } });
      }
      if (url.pathname === "/api/v1/query") {
        const t = Number(url.searchParams.get("time")) * 1000;
        if (q.startsWith("count by (service, tenant)")) {
          const pairs = [...new Map(series.filter((s) => s.name === "triage_http_requests").map((s) => [`${s.labels.service}|${s.labels.tenant}`, s.labels])).values()];
          return send(200, { status: "success", data: { resultType: "vector", result: pairs.map((l) => ({ metric: { service: l.service, tenant: l.tenant }, value: [t / 1000, "1"] })) } });
        }
        const all = series.filter((s) => s.name === "triage_http_requests").flatMap((s) => s.samples);
        if (q.startsWith("max(max_over_time(timestamp")) return send(200, { status: "success", data: { resultType: "vector", result: [{ metric: {}, value: [t / 1000, String(Math.max(...all.map(([ts]) => ts)) / 1000)] }] } });
        if (q.startsWith("min(min_over_time(timestamp")) return send(200, { status: "success", data: { resultType: "vector", result: [{ metric: {}, value: [t / 1000, String(Math.min(...all.map(([ts]) => ts)) / 1000)] }] } });
        if (q.startsWith("sum(count_over_time(")) return send(200, { status: "success", data: { resultType: "vector", result: [{ metric: {}, value: [t / 1000, String(all.length)] }] } });
        const v = evaluate(series, q, t);
        return send(200, { status: "success", data: { resultType: "vector", result: v === undefined ? [] : [{ metric: {}, value: [t / 1000, fmt(v)] }] } });
      }
      send(404, { status: "error", error: "not found" });
    } catch (err) {
      send(400, { status: "error", errorType: "bad_data", error: err.message });
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => server.close(r)) };
}
