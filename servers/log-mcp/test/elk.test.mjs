// Tests for the Elasticsearch adapter, against test-support/fake-es.mjs (no Docker needed). The live test against a real
// Elasticsearch is elk.live.test.mjs. Run with: npm test.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElkLogSource, MAX_RECORDS, buildQuery } from "../dist/sources/elk.js";
import { JsonlLogSource } from "../dist/sources/jsonl.js";
import { LogSourceUnavailableError } from "../dist/sources/types.js";
import { LogService, loadTenants, resolveWindow } from "../dist/logs.js";
import { loadConfig } from "../dist/config.js";
import { startFakeEs } from "../test-support/fake-es.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const TENANTS = resolve(ROOT, "..", "..", "data", "tenants.json");
const READER = { username: "triage_reader", password: "reader-pw" };

let dir, logFile, records, es, elk, jsonl;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "log-mcp-elk-"));
  logFile = join(dir, "app-logs.jsonl");
  execFileSync(process.execPath, [join(ROOT, "dist", "generate.js"), "--out", logFile], { stdio: "pipe" });
  records = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  es = await startFakeEs();
  es.load("app-logs", records, READER);
  elk = new ElkLogSource({ url: es.url, index: "app-logs", ...READER });
  jsonl = new JsonlLogSource(logFile);
});
after(async () => {
  await es.close();
  rmSync(dir, { recursive: true, force: true });
});

const key = (r) => `${r.timestamp}|${r.requestId}|${r.message}`;
const sameRecords = (a, b) => assert.deepEqual(a.map(key).sort(), b.map(key).sort());
const closedPort = () => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

test("every query is scoped by a tenant filter the adapter builds; other filters map one to one", () => {
  const q = buildQuery({ tenantId: "tenant-a", from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-02T00:00:00Z"), service: "Webhooks", minLevel: "warn", status: 502, errorCode: "err-429" });
  const f = q.query.bool.filter;
  assert.deepEqual(f[0], { term: { tenant_id: "tenant-a" } }); // always first, always present
  assert.deepEqual(f[1], { range: { timestamp: { gte: "2026-12-01T00:00:00.000Z", lte: "2026-12-02T00:00:00.000Z" } } });
  assert.deepEqual(f[2], { term: { service: "webhooks" } });
  assert.deepEqual(f[3], { terms: { level: ["warn", "error"] } });
  assert.deepEqual(f[4], { term: { status: 502 } });
  assert.deepEqual(f[5], { term: { errorCode: { value: "err-429", case_insensitive: true } } });
  assert.deepEqual(q.sort, [{ timestamp: { order: "desc" } }]);
  assert.equal(q.size, MAX_RECORDS);
  assert.equal(buildQuery({ tenantId: "tenant-b" }).query.bool.filter.length, 1);
});

test("returns the same records as the JSONL adapter for the same queries", async () => {
  const w = resolveWindow({ sinceMinutes: 10_080 });
  const queries = [
    { tenantId: "tenant-a" },
    { tenantId: "tenant-a", from: w.from, to: w.to, service: "webhooks", status: 502 },
    { tenantId: "tenant-b", minLevel: "warn" },
    { tenantId: "tenant-c", errorCode: "err-429" }, // lower case still matches ERR-429
    { tenantId: "tenant-d", level: "error", from: new Date(Date.now() - 6 * 3600_000) },
    { tenantId: "tenant-a", service: "no-such-service" },
  ];
  for (const q of queries) {
    const [a, b] = [await elk.query(q), await jsonl.query(q)];
    sameRecords(a, b);
    for (let i = 1; i < a.length; i++) assert.ok(a[i - 1].timestamp >= a[i].timestamp, "newest first");
  }
  assert.ok((await elk.query({ tenantId: "tenant-c", errorCode: "err-429" })).length > 0);
  assert.deepEqual(await elk.stats(), await jsonl.stats());
});

test("summaries and the tenant ranking match between the two sources", async () => {
  const tenants = loadTenants(TENANTS);
  const [onElk, onJsonl] = [new LogService(elk, tenants), new LogService(jsonl, tenants)];
  const w = resolveWindow({ sinceMinutes: 10_080 });
  const strip = ({ source, nativeQuery, ...s }) => ({ ...s, groups: s.groups.map(({ lastSeenMinutesAgo, ...g }) => g) }); // source and nativeQuery differ by design
  assert.deepEqual(strip(await onElk.errorSummary("tenant-a", w)), strip(await onJsonl.errorSummary("tenant-a", w)));
  const rank = (r) => r.tenants.map((t) => [t.tenantId, t.errorRecords, t.errorRate]);
  assert.deepEqual(rank(await onElk.tenantRisk(w)), rank(await onJsonl.tenantRisk(w)));
});

test("a hit for another tenant is dropped even if Elasticsearch returns it", async () => {
  es.extraHits.push({ ...records.find((r) => r.tenant_id === "tenant-b"), message: "LEAKED from tenant-b" });
  try {
    const rows = await elk.query({ tenantId: "tenant-a" });
    assert.ok(rows.every((r) => r.tenant_id === "tenant-a"));
    assert.ok(!rows.some((r) => r.message === "LEAKED from tenant-b"));
  } finally {
    es.extraHits.length = 0;
  }
  await assert.rejects(elk.query({ tenantId: "*" }), /exactly one tenant_id/);
  await assert.rejects(elk.query({}), /exactly one tenant_id/);
});

test("failures say what to fix and never include the password", async () => {
  const expectUnavailable = async (source, pattern) => {
    const e = await source.query({ tenantId: "tenant-a" }).catch((x) => x);
    assert.ok(e instanceof LogSourceUnavailableError, String(e));
    assert.match(e.message, pattern);
    assert.ok(!e.message.includes("wrong-pw") && !e.message.includes("reader-pw"));
  };
  await expectUnavailable(new ElkLogSource({ url: es.url, index: "app-logs", username: "triage_reader", password: "wrong-pw" }), /rejected the credentials for user triage_reader.*ES_PASSWORD/);
  await expectUnavailable(new ElkLogSource({ url: es.url, index: "other-index", ...READER }), /may not read index other-index/);
  await expectUnavailable(new ElkLogSource({ url: es.url, index: "missing", username: "elastic", password: "elastic-pw" }), /Index missing does not exist.*seed-elk/);
  await expectUnavailable(new ElkLogSource({ url: `http://127.0.0.1:${await closedPort()}`, index: "app-logs", ...READER }), /not reachable.*docker compose up -d.*LOG_SOURCE=jsonl/);
  assert.ok(!elk.description.includes("reader-pw"));
  assert.ok(es.requests.filter((r) => r.user === "triage_reader").every((r) => r.method === "POST" && r.path.endsWith("/_search")), "the reader only searches");
});

test("more matches than one response can hold are refused, not silently cut", async () => {
  const many = Array.from({ length: MAX_RECORDS + 1 }, (_, i) => ({ ...records[0], tenant_id: "tenant-a", requestId: `req_${i}` }));
  const big = await startFakeEs();
  big.load("app-logs", many, READER);
  try {
    const source = new ElkLogSource({ url: big.url, index: "app-logs", ...READER });
    await assert.rejects(source.query({ tenantId: "tenant-a" }), /More than 10,000 log records match/);
    assert.equal((await source.query({ tenantId: "tenant-a", service: "no-such-service" })).length, 0);
  } finally {
    await big.close();
  }
});

test("LOG_SOURCE settings are checked at start-up", () => {
  assert.deepEqual(loadConfig({}).source, { kind: "jsonl" });
  assert.deepEqual(loadConfig({ LOG_SOURCE: "elk", ES_PASSWORD: "p" }).source, { kind: "elk", url: "http://127.0.0.1:9200", index: "app-logs", username: "triage_reader", password: "p" });
  assert.throws(() => loadConfig({ LOG_SOURCE: "splunk" }), /jsonl, elk or oci/);
  assert.throws(() => loadConfig({ LOG_SOURCE: "elk" }), /needs ES_PASSWORD/);
  assert.throws(() => loadConfig({ LOG_SOURCE: "elk", ES_PASSWORD: "p", ES_URL: "http://elastic:secret@127.0.0.1:9200" }), /must not contain credentials/);
  assert.throws(() => loadConfig({ LOG_SOURCE: "elk", ES_PASSWORD: "p", ES_URL: "file:///etc/passwd" }), /http:\/\/ or https:\/\//);
  assert.throws(() => loadConfig({ LOG_SOURCE: "elk", ES_PASSWORD: "p", ES_INDEX: "app-logs,.security" }), /plain index name/);
});

test("MCP server over stdio with LOG_SOURCE=elk: tools read Elasticsearch, and a stopped one is reported", async () => {
  const base = { ...process.env, LOG_SOURCE: "elk", ES_USERNAME: READER.username, ES_PASSWORD: READER.password, TENANTS_FILE: TENANTS, LOG_AUDIT_FILE: join(dir, "audit.jsonl"), DEPLOY_FILE: join(dir, "deploys.jsonl"), MCP_LOG_FILE: "off" };
  const connect = async (url) => {
    const client = new Client({ name: "elk-test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], env: { ...base, ES_URL: url }, stderr: "ignore" }));
    return client;
  };
  const up = await connect(es.url);
  try {
    const res = await up.callTool({ name: "get_error_summary", arguments: { tenantId: "tenant-a", sinceMinutes: 10_080 } });
    const summary = JSON.parse(res.content[0].text);
    assert.equal(summary.groups[0].docsQuery, "webhooks 502");
    const sources = JSON.parse((await up.readResource({ uri: "logs://sources" })).contents[0].text);
    assert.equal(sources.sources[0].name, "elasticsearch");
    assert.ok(!JSON.stringify(sources).includes(READER.password));
  } finally {
    await up.close();
  }
  const down = await connect(`http://127.0.0.1:${await closedPort()}`); // the server still starts
  try {
    const res = await down.callTool({ name: "search_logs", arguments: { tenantId: "tenant-a" } });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Elasticsearch is not reachable/);
  } finally {
    await down.close();
  }
});
