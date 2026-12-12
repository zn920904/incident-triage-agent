// Tests for log-mcp. Run with: npm test (builds first, then uses node:test against dist/).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { maskDeep, maskText } from "../dist/shared/pii.js";
import { JsonlLogSource } from "../dist/sources/jsonl.js";
import { LogService, loadTenants, resolveWindow } from "../dist/logs.js";
import { DeployHistory } from "../dist/deploys.js";

const ROOT = resolve(import.meta.dirname, "..");
const TENANTS = resolve(ROOT, "..", "..", "data", "tenants.json");
// Raw PII planted by the generator; none of it may appear in any output
const RAW_PII = ["ops@acme-corp.example", "@tenant-a.example", "finance@tenant-c.example", "203.0.113.42", "198.51.100.", "4242 4242 4242 4242", "sk_live_", "tf_live_", "eyJhbGci"];

let dir, logFile, auditFile, logs;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "log-mcp-"));
  logFile = join(dir, "app-logs.jsonl");
  auditFile = join(dir, "audit.jsonl");
  execFileSync(process.execPath, [join(ROOT, "dist", "generate.js"), "--out", logFile], { stdio: "pipe" });
  logs = new LogService(new JsonlLogSource(logFile), loadTenants(TENANTS), auditFile);
});
after(() => rmSync(dir, { recursive: true, force: true }));

const last = (minutes) => resolveWindow({ sinceMinutes: minutes });
const assertNoPii = (value) => {
  const text = JSON.stringify(value);
  for (const p of RAW_PII) assert.ok(!text.includes(p), `raw PII leaked: ${p}`);
};

// ── masking ────────────────────────────────────────────────────
test("masks compressed IPv6, phone numbers and Basic credentials, and leaves look-alikes alone", () => {
  const counts = {};
  const out = maskText("from 2001:db8::7334, fe80::1ff:fe23:4567:890a and ::1; call +1 415 555 0134, (415) 555-0199, +44 20 7946 0958 or 415-555-0199; Authorization: Basic dXNlcjpwYXNzd29yZA==, Proxy-Authorization: Basic Zm9vOmJhcg==", counts);
  assert.equal(out, "from [IP], [IP] and [IP]; call [PHONE], [PHONE], [PHONE] or [PHONE]; Authorization: Basic [TOKEN], Proxy-Authorization: Basic [TOKEN]");
  assert.deepEqual(counts, { token: 2, ip: 3, phone: 4 });
  const plain = "std::string at 14:06:59 on 2026-12-12, v2.3.1, req_ab12:cd, Basic plan users, 30000ms, depth=12000, 6949 records";
  assert.equal(maskText(plain), plain);
});

test("masks each PII kind with a placeholder and counts it", () => {
  const counts = {};
  const out = maskText("mail ops@acme.example ip 203.0.113.42 auth Bearer abc.def-123 jwt eyJa.eyJb.sig key sk_live_ABCDEFGH12 api_key=hunter2 (password: 's3cret') card 4242 4242 4242 4242", counts);
  assert.equal(out, "mail [EMAIL] ip [IP] auth Bearer [TOKEN] jwt [TOKEN] key [API_KEY] api_key=[API_KEY] (password: '[API_KEY]') card [CARD]");
  assert.deepEqual(counts, { token: 2, apiKey: 3, email: 1, ip: 1, card: 1 });
});

test("does not mask things that only look like PII", () => {
  const text = "reindex stopped at 62% (1240000 of 2000000 docs) req_hcb8uj8v v2.3 at 2026-12-10T03:31:44Z host hooks.acme-corp.example 1234 5678 9012 3456";
  assert.equal(maskText(text), text); // last digit run fails the Luhn check
});

test("no raw PII survives masking anywhere in the generated logs", () => {
  const all = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(RAW_PII.some((p) => JSON.stringify(all).includes(p))); // the fixture really contains PII
  assertNoPii(maskDeep(all));
});

// ── tenant isolation ───────────────────────────────────────────
test("the adapter refuses queries without a tenant and never mixes tenants", async () => {
  const source = new JsonlLogSource(logFile);
  await assert.rejects(source.query({}), /exactly one tenant_id/);
  await assert.rejects(source.query({ tenantId: "*" }), /exactly one tenant_id/);
  const rows = await source.query({ tenantId: "tenant-a" });
  assert.ok(rows.length > 0 && rows.every((r) => r.tenant_id === "tenant-a"));
});

test("unknown tenants are rejected; another tenant's name finds nothing", async () => {
  await assert.rejects(logs.search({ tenantId: "tenant-z", window: last(1440), limit: 5 }), /Unknown tenant/);
  const res = await logs.search({ tenantId: "tenant-a", text: "tenant-c", window: last(10_080), limit: 5 });
  assert.equal(res.total, 0);
});

// ── search and summary ─────────────────────────────────────────
test("search returns masked records, newest first, and reports redactions", async () => {
  const res = await logs.search({ tenantId: "tenant-a", service: "webhooks", status: 502, window: last(1440), limit: 10 });
  assert.equal(res.total, 60);
  assert.equal(res.returned, 10);
  assert.ok(res.records.every((r, i, a) => i === 0 || a[i - 1].timestamp >= r.timestamp));
  assert.equal(res.records[0].clientIp, "[IP]");
  assert.match(res.records[0].message, /owner \[EMAIL\], source \[IP\]/);
  assert.ok(res.redactions.email >= 10 && res.redactions.ip >= 20);
  assertNoPii(res);
});

test("text search runs on masked text, so it cannot probe for an email", async () => {
  assert.equal((await logs.search({ tenantId: "tenant-a", text: "ops@acme-corp.example", window: last(1440), limit: 5 })).total, 0);
  assert.equal((await logs.search({ tenantId: "tenant-a", text: "upstream connect error", window: last(1440), limit: 5 })).total, 60);
});

test("search text is literal: wildcard, regex and quote characters match only themselves", async () => {
  const count = async (text) => (await logs.search({ tenantId: "tenant-a", text, window: last(1440), limit: 5 })).total;
  assert.equal(await count("upstream connect error"), 60);
  for (const text of ["upstream%error", "upstream_connect", "upstream.*error", "upstream connect error' or tenantId <> '", "%"]) {
    assert.equal(await count(text), 0, text);
  }
  // request ids look like req_hcb8uj8v: as LIKE patterns "re_" and "req%" would match every one of them
  assert.ok((await count("req_")) > 0);
  assert.equal(await count("re_"), 0);
  assert.equal(await count("req%"), 0);
  // the filter never widens to another tenant: tenant-a sees only its own records
  const all = await logs.search({ tenantId: "tenant-a", text: "error", window: last(10_080), limit: 200 });
  assert.ok(all.records.length > 0);
  assert.ok(all.records.every((r) => r.tenant_id === "tenant-a"), "a record from another tenant was returned");
});

test("error summary groups by service + status + code and suggests a docs query", async () => {
  const s = await logs.errorSummary("tenant-a", last(1440));
  assert.deepEqual([s.groups[0].service, s.groups[0].status, s.groups[0].errorCode, s.groups[0].count], ["webhooks", 502, "502", 60]);
  assert.equal(s.groups[0].docsQuery, "webhooks 502");
  const age = Math.round((Date.now() - Date.parse(s.groups[0].lastSeen)) / 60_000); // server-computed age matches the timestamp
  assert.ok(Math.abs(s.groups[0].lastSeenMinutesAgo - age) <= 1);
  assert.ok(s.groups.some((g) => g.service === "auth" && g.status === 504 && g.count === 20));
  assert.ok(s.errorRate > 0 && s.errorRate < 100);
  assertNoPii(s);
  const d = await logs.errorSummary("tenant-d", last(1440)); // no error code: service + keywords, slow 200s marked delayed
  assert.deepEqual(d.groups.map((g) => g.docsQuery).sort(), ["delivery-queue slow endpoint holding", "payments-api 500", "webhooks delayed latency delivered"]);
  const c = await logs.errorSummary("tenant-c", last(4320), "reporting");
  assert.deepEqual([c.groups[0].status, c.groups[0].docsQuery], [504, "reporting 504"]);
});

test("a window with no data explains why", async () => {
  const old = resolveWindow({ from: "2020-01-01T00:00:00Z", to: "2020-01-02T00:00:00Z" });
  const res = await logs.search({ tenantId: "tenant-b", window: old, limit: 5 });
  assert.equal(res.total, 0);
  assert.match(res.hint, /No logs for tenant-b/);
});

test("the audit log records who asked what, never log contents", () => {
  const lines = readFileSync(auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(lines.length >= 5 && lines.every((l) => l.tool && l.tenantId && l.timestamp));
  assert.ok(!readFileSync(auditFile, "utf8").includes("upstream connect error or disconnect"));
  // the query text is masked too: searching for an email does not write that email to the audit file
  assert.ok(!readFileSync(auditFile, "utf8").includes("ops@acme-corp.example"));
  assert.ok(lines.some((l) => l.filters?.text === "[EMAIL]"));
});

// ── tenant risk (all tenants, counts only) ─────────────────────
test("tenant risk ranks every tenant by error rate and dates the figures", async () => {
  const r = await logs.tenantRisk(last(1440));
  assert.equal(r.tenants.length, 4);
  assert.deepEqual(r.tenants.map((t) => t.tenantId).sort(), ["tenant-a", "tenant-b", "tenant-c", "tenant-d"]);
  const rates = r.tenants.map((t) => t.errorRate);
  assert.deepEqual(rates, [...rates].sort((a, b) => b - a)); // highest error rate first
  assert.equal(r.tenants[0].tenantId, "tenant-a"); // the generated webhook 502 incident
  assert.deepEqual(r.tenants[0].topError, { service: "webhooks", status: 502, errorCode: "502", count: r.tenants[0].topError.count });
  assert.ok(Date.parse(r.as_of) <= Date.parse(r.snapshot_at)); // as_of = newest log, never later than the query
  assert.equal(r.tenants.find((t) => t.tenantId === "tenant-a").tier, "enterprise");
});

test("tenant risk flags a failure shared by several tenants as a platform signal", async () => {
  const r = await logs.tenantRisk(last(1440));
  const payments = r.sharedFailures.find((f) => f.service === "payments-api" && f.status === 500);
  assert.ok(payments && payments.tenants.length >= 2, "payments 500 should appear in more than one tenant");
  assert.ok(!r.sharedFailures.some((f) => f.service === "webhooks" && f.status === 502)); // tenant-a only
});

test("tenant risk returns counts only: no log text, request IDs or PII", async () => {
  const r = await logs.tenantRisk(last(10_080));
  const text = JSON.stringify(r);
  assertNoPii(r);
  assert.ok(!text.includes("req_") && !text.includes("upstream connect error"));
  const audit = readFileSync(auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.tool === "get_tenant_risk");
  assert.ok(audit.length >= 1 && audit.every((l) => l.tenants === 4 && !("groups" in l)));
});

test("tenant risk on an empty window explains why", async () => {
  const r = await logs.tenantRisk(resolveWindow({ from: "2020-01-01T00:00:00Z", to: "2020-01-02T00:00:00Z" }));
  assert.ok(r.tenants.every((t) => t.totalRecords === 0 && t.errorRate === 0));
  assert.match(r.hint, /newest log in the source/);
});

// ── deploy history ─────────────────────────────────────────────
test("deploys: newest first, filtered by service and window, no tenant data", async () => {
  const history = DeployHistory.fromFile(join(dir, "deploys.jsonl"));
  assert.deepEqual(history.services(), ["auth", "edge-gateway", "payments-api", "public-api", "search", "webhooks"]);
  const week = history.list(last(10_080));
  assert.equal(week.count, 6);
  assert.ok(week.deploys.every((d, i, a) => i === 0 || a[i - 1].at >= d.at)); // newest first
  assert.ok(!/tenant|@|req_/.test(JSON.stringify(week))); // platform history only
  const pay = history.list(last(10_080), "payments-api");
  assert.deepEqual(pay.deploys.map((d) => [d.version, d.previousVersion, d.status]), [["v2.3", "v2.2", "succeeded"]]);
  assert.equal(history.list(last(60), "payments-api").count, 0);
  assert.match(history.list(last(60), "payments-api").hint, /Widen sinceMinutes/);
});

test("deploys: payments-api v2.3 lands before the first payments 500 in every tenant", async () => {
  const deployAt = DeployHistory.fromFile(join(dir, "deploys.jsonl")).list(last(10_080), "payments-api").deploys[0].at;
  for (const tenantId of ["tenant-a", "tenant-b", "tenant-c", "tenant-d"]) {
    const errors = await logs.search({ tenantId, service: "payments-api", status: 500, window: last(10_080), limit: 100 });
    assert.ok(errors.total > 0);
    assert.ok(errors.records.every((r) => r.timestamp > deployAt), tenantId);
  }
});

test("deploys: a missing or damaged file gives an empty history, not a crash", () => {
  assert.equal(DeployHistory.fromFile(join(dir, "no-such-file.jsonl")).list(last(10_080)).count, 0);
  const bad = join(dir, "bad-deploys.jsonl");
  writeFileSync(bad, '{"timestamp":"2026-01-01T00:00:00Z","service":"Bad Name","version":"1","previousVersion":"0","status":"succeeded","summary":"x"}\nnot json\n');
  assert.deepEqual(DeployHistory.fromFile(bad).services(), []);
});

// ── end to end over stdio ──────────────────────────────────────
test("MCP server: tools, resources, validation and masking over stdio", async () => {
  const env = { ...process.env, LOG_FILE: logFile, LOG_AUDIT_FILE: auditFile, TENANTS_FILE: TENANTS };
  const client = new Client({ name: "log-mcp-test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], env, stderr: "ignore" }));
  const call = async (name, args) => client.callTool({ name, arguments: args });
  try {
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), ["classify_failure", "correlate_metrics", "correlate_request", "get_error_summary", "get_service_metrics", "get_tenant_risk", "list_deploys", "search_logs"]);
    const deploys = JSON.parse((await call("list_deploys", { service: "payments-api", sinceMinutes: 10_080 })).content[0].text);
    assert.equal(deploys.deploys[0].version, "v2.3");
    const unknownService = await call("list_deploys", { service: "billing" }).catch((e) => e); // not in the enum built from the history
    assert.match(String(unknownService.message ?? unknownService.content?.[0]?.text), /-32602|Input validation/);
    const tooWide = await call("list_deploys", { sinceMinutes: 20_000 }).catch((e) => e); // over the 7-day cap
    assert.match(String(tooWide.message ?? tooWide.content?.[0]?.text), /-32602|Input validation/);
    assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));

    const summary = JSON.parse((await call("get_error_summary", { tenantId: "TENANT-A" })).content[0].text); // case-insensitive
    assert.equal(summary.groups[0].docsQuery, "webhooks 502");
    assert.equal(summary.tier, "enterprise"); // tier comes with the summary so escalation rules can be applied
    assertNoPii(summary);

    // Inspector sends "" for a field that was typed in and then cleared: treat it as no filter
    const pay = JSON.parse((await call("search_logs", { tenantId: "tenant-b", text: "", service: "payments-api", errorCode: "", status: 500, sinceMinutes: 2880 })).content[0].text);
    assert.ok(pay.total > 0 && pay.records.every((r) => r.tenant_id === "tenant-b"));
    assert.match(pay.records[0].message, /card \[CARD\] for \[EMAIL\] \(api_key=\[API_KEY\]\)/);
    assertNoPii(pay);

    const bad = await call("search_logs", { tenantId: "*" });
    assert.equal(bad.isError, true); // schema rejects anything but tenant-xxx (-32602)
    const unknown = await call("search_logs", { tenantId: "tenant-z" });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /Unknown tenant/);

    const listed = (await client.listResources()).resources;
    assert.deepEqual(listed.map((r) => r.uri), ["logs://sources", "logs://tenants/tenant-a/recent-errors", "logs://tenants/tenant-b/recent-errors", "logs://tenants/tenant-c/recent-errors", "logs://tenants/tenant-d/recent-errors"]);
    const sources = JSON.parse((await client.readResource({ uri: "logs://sources" })).contents[0].text);
    assert.equal(sources.tenants.length, 4);
    const recent = JSON.parse((await client.readResource({ uri: "logs://tenants/tenant-d/recent-errors" })).contents[0].text);
    assert.ok(recent.groups.some((g) => g.service === "delivery-queue"));
    await assert.rejects(client.readResource({ uri: "logs://tenants/tenant-z/recent-errors" }), (e) => e.code === -32002);
  } finally {
    await client.close();
  }
});
