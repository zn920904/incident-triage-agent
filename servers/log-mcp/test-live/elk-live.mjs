// Live checks against the real Elasticsearch from docker-compose.yml, after scripts/seed-elk.mjs has loaded
// data/generated/app-logs.jsonl. Not part of npm test (that one needs no Docker). Run with: npm run test:live
// (reads servers/log-mcp/.env, which must set LOG_SOURCE=elk).
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { ElkLogSource } from "../dist/sources/elk.js";
import { JsonlLogSource } from "../dist/sources/jsonl.js";
import { LogService, loadTenants, resolveWindow } from "../dist/logs.js";
import { loadConfig } from "../dist/config.js";

const cfg = loadConfig();
let elk, jsonl, es;
before(() => {
  assert.equal(cfg.source.kind, "elk", "set LOG_SOURCE=elk in servers/log-mcp/.env");
  elk = new ElkLogSource(cfg.source);
  jsonl = new JsonlLogSource(cfg.logFile);
  const auth = "Basic " + Buffer.from(`${cfg.source.username}:${cfg.source.password}`).toString("base64");
  // a raw request as the reader, for the checks the adapter itself would never send
  es = async (method, path, body) => {
    const res = await fetch(cfg.source.url + path, { method, headers: { authorization: auth, "content-type": "application/json" }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
});

test("Elasticsearch holds exactly the generated file (re-run npm run seed-elk after npm run generate)", async () => {
  assert.deepEqual(await elk.stats(), await jsonl.stats());
});

test("every tenant and filter returns the same records as the JSONL file", async () => {
  const key = (r) => `${r.timestamp}|${r.requestId}|${r.message}`;
  const w = resolveWindow({ sinceMinutes: 10_080 });
  for (const tenantId of ["tenant-a", "tenant-b", "tenant-c", "tenant-d"]) {
    for (const q of [{}, { minLevel: "warn" }, { status: 502 }, { errorCode: "err-429" }, { service: "payments-api", from: w.from, to: w.to }]) {
      const [a, b] = [await elk.query({ tenantId, ...q }), await jsonl.query({ tenantId, ...q })];
      assert.deepEqual(a.map(key).sort(), b.map(key).sort(), `${tenantId} ${JSON.stringify(q)}`);
    }
  }
});

test("error summaries match between the two sources", async () => {
  const tenants = loadTenants(cfg.tenantsFile);
  const w = resolveWindow({ sinceMinutes: 10_080 });
  const strip = ({ source, nativeQuery, ...s }) => ({ ...s, groups: s.groups.map(({ lastSeenMinutesAgo, ...g }) => g) }); // source and nativeQuery differ by design
  for (const t of tenants) {
    assert.deepEqual(strip(await new LogService(elk, tenants).errorSummary(t.id, w)), strip(await new LogService(jsonl, tenants).errorSummary(t.id, w)), t.id);
  }
});

test("the reader can search its index and do nothing else", async () => {
  assert.equal((await es("POST", `/${cfg.source.index}/_doc`, { tenant_id: "tenant-a", message: "probe" })).status, 403);
  assert.equal((await es("DELETE", `/${cfg.source.index}`)).status, 403);
  assert.equal((await es("GET", "/_security/user")).status, 403);
  assert.equal((await es("GET", "/_cluster/settings")).status, 403); // no cluster privileges at all
});

test("PII fields cannot be searched, even by a query sent straight to Elasticsearch", async () => {
  const r = await es("POST", `/${cfg.source.index}/_search`, { query: { term: { userEmail: "ops@acme-corp.example" } } });
  assert.equal(r.status, 400);
  assert.match(JSON.stringify(r.body), /not indexed/);
});
