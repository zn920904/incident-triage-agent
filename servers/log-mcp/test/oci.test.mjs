// Tests for the OCI Logging mock (LQL-style queries) and for choosing a log source per call.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LqlError, OciLqlMockSource, SCOPE, parseLql, quote, toLql } from "../dist/sources/oci-lql-mock.js";
import { JsonlLogSource } from "../dist/sources/jsonl.js";
import { LogService, UnknownSourceError, loadTenants, resolveWindow } from "../dist/logs.js";
import { loadConfig } from "../dist/config.js";

const ROOT = resolve(import.meta.dirname, "..");
const TENANTS = resolve(ROOT, "..", "..", "data", "tenants.json");

let dir, logFile, auditFile, oci, jsonl;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "log-mcp-oci-"));
  logFile = join(dir, "app-logs.jsonl");
  auditFile = join(dir, "audit.jsonl");
  execFileSync(process.execPath, [join(ROOT, "dist", "generate.js"), "--out", logFile], { stdio: "pipe" });
  oci = new OciLqlMockSource(logFile);
  jsonl = new JsonlLogSource(logFile);
});
after(() => rmSync(dir, { recursive: true, force: true }));

const key = (r) => `${r.timestamp}|${r.requestId}|${r.message}`;

test("each query becomes one LQL search: tenant first, filters joined by and, newest first", () => {
  assert.equal(toLql({ tenantId: "tenant-a" }), `search "${SCOPE}" | where data.tenant_id = 'tenant-a' | sort by datetime desc`);
  assert.equal(
    toLql({ tenantId: "tenant-c", service: "Reporting", minLevel: "warn", status: 429, errorCode: "ERR-429" }),
    `search "${SCOPE}" | where data.tenant_id = 'tenant-c' and data.service = 'reporting' and (data.level = 'warn' or data.level = 'error') and data.status = 429 and lower(data.errorCode) = 'err-429' | sort by datetime desc`,
  );
  assert.equal(toLql({ tenantId: "tenant-a", minLevel: "error" }).includes("data.level = 'error'"), true); // one level: no parentheses
  assert.equal(quote("it's"), "'it''s'");
});

test("returns the same records as the JSONL adapter for the same queries", async () => {
  const w = resolveWindow({ sinceMinutes: 10_080 });
  for (const q of [
    { tenantId: "tenant-a" },
    { tenantId: "tenant-a", from: w.from, to: w.to, service: "webhooks", status: 502 },
    { tenantId: "tenant-b", minLevel: "warn" },
    { tenantId: "tenant-c", errorCode: "err-429" },
    { tenantId: "tenant-d", level: "error", from: new Date(Date.now() - 6 * 3600_000) },
    { tenantId: "tenant-a", service: "no-such-service" },
  ]) {
    const [a, b] = [await oci.query(q), await jsonl.query(q)];
    assert.deepEqual(a.map(key).sort(), b.map(key).sort(), JSON.stringify(q));
    for (let i = 1; i < a.length; i++) assert.ok(a[i - 1].timestamp >= a[i].timestamp, "newest first");
  }
  assert.ok((await oci.query({ tenantId: "tenant-c", errorCode: "err-429" })).length > 0);
  assert.deepEqual(await oci.stats(), await jsonl.stats());
});

test("a value cannot break out of its quotes and reach another tenant", async () => {
  const hostile = "x' or data.tenant_id = 'tenant-b";
  const lql = toLql({ tenantId: "tenant-a", errorCode: hostile });
  assert.ok(lql.includes("'x'' or data.tenant_id = ''tenant-b'"), lql); // stays one literal
  assert.equal(parseLql(lql).where.length, 2); // tenant + errorCode, nothing more
  assert.deepEqual(await oci.query({ tenantId: "tenant-a", errorCode: hostile }), []);
  const svc = await oci.query({ tenantId: "tenant-a", service: "webhooks') or (data.tenant_id = 'tenant-b" });
  assert.deepEqual(svc, []);
});

test("the mock refuses queries without exactly one plain tenant filter, and syntax it does not know", () => {
  const run = (where) => oci.run(`search "${SCOPE}" | where ${where} | sort by datetime desc`);
  assert.throws(() => run("data.service = 'webhooks'"), /exactly one tenant_id/);
  assert.throws(() => run("data.tenant_id = 'tenant-a' and data.tenant_id = 'tenant-b'"), /exactly one tenant_id/);
  assert.throws(() => run("(data.tenant_id = 'tenant-a' or data.tenant_id = 'tenant-b')"), /exactly one tenant_id/);
  assert.throws(() => run("data.tenant_id = '*'"), /exactly one tenant_id/);
  assert.throws(() => run("data.tenant_id = 'tenant-a' or data.tenant_id = 'tenant-b'"), LqlError); // or outside parentheses
  assert.throws(() => run("data.tenant_id = 'tenant-a' and data.userEmail = 'a@b.example'"), /unknown field "data.userEmail"/); // PII is not a query field
  assert.throws(() => oci.run(`search "other/logs" | where data.tenant_id = 'tenant-a'`), /unknown search scope/);
  assert.throws(() => oci.run(`search "${SCOPE}" | where data.tenant_id = 'tenant-a' | stats count`), /unsupported stage "stats"/);
  assert.throws(() => oci.run(`search "${SCOPE}" | where data.tenant_id = 'tenant-a`), /unterminated string literal/);
});

test("one LogService, several sources: default first, a source per call, its name and query in the answer", async () => {
  const tenants = loadTenants(TENANTS);
  const logs = new LogService([jsonl, oci], tenants, auditFile);
  assert.deepEqual(logs.sourceNames(), ["jsonl", "oci-logging-mock"]);
  const w = resolveWindow({ sinceMinutes: 10_080 });
  const byDefault = await logs.search({ tenantId: "tenant-a", window: w, limit: 5, status: 502 });
  assert.equal(byDefault.source, "jsonl");
  assert.equal(byDefault.nativeQuery, undefined); // the file has no query language
  const viaOci = await logs.search({ tenantId: "tenant-a", window: w, limit: 5, status: 502, source: "oci-logging-mock" });
  assert.equal(viaOci.source, "oci-logging-mock");
  assert.match(viaOci.nativeQuery, /^search "triage\/app-logs" \| where data.tenant_id = 'tenant-a' and data.status = 502/);
  assert.equal(viaOci.total, byDefault.total);
  // free text in the native query is masked like any other output
  const masked = await logs.search({ tenantId: "tenant-a", window: w, limit: 1, errorCode: "ops@acme-corp.example", source: "oci-logging-mock" });
  assert.ok(masked.nativeQuery.includes("[EMAIL]") && !masked.nativeQuery.includes("acme-corp"));
  const summary = await logs.errorSummary("tenant-a", w, undefined, "get_error_summary", "oci-logging-mock");
  assert.equal(summary.source, "oci-logging-mock");
  assert.equal((await logs.tenantRisk(w, undefined, "oci-logging-mock")).source, "oci-logging-mock");
  await assert.rejects(logs.search({ tenantId: "tenant-a", window: w, limit: 1, source: "splunk" }), UnknownSourceError);
  const audit = readFileSync(auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual([...new Set(audit.map((a) => a.source))].sort(), ["jsonl", "oci-logging-mock"]); // every audit line names its source
  const listed = await logs.sources();
  assert.deepEqual(listed.sources.map((s) => [s.name, s.default, s.available]), [["jsonl", true, true], ["oci-logging-mock", false, true]]);
  assert.equal(listed.sources[1].queryLanguage, "OCI Logging query language (LQL-style, mock)");
  assert.throws(() => new LogService([jsonl, jsonl], tenants), /unique/);
});

test("LOG_SOURCE=oci makes the mock the default", () => {
  assert.deepEqual(loadConfig({ LOG_SOURCE: "oci" }).source, { kind: "oci" });
});

test("MCP server over stdio: source is an enum on three tools, and LOG_SOURCE=oci answers with LQL", async () => {
  const env = { ...process.env, LOG_FILE: logFile, LOG_AUDIT_FILE: auditFile, TENANTS_FILE: TENANTS, LOG_SOURCE: "oci", MCP_LOG_FILE: "off" };
  const client = new Client({ name: "oci-test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], env, stderr: "ignore" }));
  try {
    const tools = (await client.listTools()).tools;
    for (const name of ["search_logs", "get_error_summary", "get_tenant_risk"]) {
      assert.deepEqual(tools.find((t) => t.name === name).inputSchema.properties.source.enum, ["oci-logging-mock", "jsonl"], name);
    }
    assert.equal(tools.find((t) => t.name === "list_deploys").inputSchema.properties.source, undefined); // deploys are not logs
    const res = JSON.parse((await client.callTool({ name: "search_logs", arguments: { tenantId: "tenant-a", status: 502, limit: 1 } })).content[0].text);
    assert.equal(res.source, "oci-logging-mock");
    assert.match(res.nativeQuery, /^search "/);
    const viaFile = JSON.parse((await client.callTool({ name: "search_logs", arguments: { tenantId: "tenant-a", status: 502, limit: 1, source: "jsonl" } })).content[0].text);
    assert.equal(viaFile.total, res.total);
    const bad = await client.callTool({ name: "search_logs", arguments: { tenantId: "tenant-a", source: "splunk" } }).catch((e) => e);
    assert.match(String(bad.message ?? bad.content?.[0]?.text), /-32602|Input validation/); // not in the enum
  } finally {
    await client.close();
  }
});
