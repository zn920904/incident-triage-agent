// Tests for scripts/seed-elk.mjs against the fake Elasticsearch in servers/log-mcp/test-support (no Docker).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MAPPING, ROLE, seed, settingsFrom } from "./seed-elk.mjs";
import { startFakeEs } from "../servers/log-mcp/test-support/fake-es.mjs";

const records = [
  { timestamp: "2026-12-01T10:00:00.000Z", tenant_id: "tenant-a", service: "webhooks", level: "error", message: "POST /hooks 502", status: 502, errorCode: "502", userEmail: "ops@acme.example" },
  { timestamp: "2026-12-01T10:01:00.000Z", tenant_id: "tenant-b", service: "auth", level: "info", message: "login ok", status: 200, clientIp: "203.0.113.7" },
];
const env = (url, extra = {}) => ({ ES_URL: url, ELASTIC_PASSWORD: "elastic-pw", ES_PASSWORD: "reader-pw", ...extra });
const quiet = { log: () => {}, waitMs: 2000 };

test("loads the records, creates a read-only user and proves what it can and cannot do", async () => {
  const es = await startFakeEs();
  const lines = [];
  try {
    assert.equal(await seed(settingsFrom(env(es.url)), records, { ...quiet, log: (l) => lines.push(l) }), true);
    assert.equal(es.indices.get("app-logs").docs.length, 2);
    assert.equal(es.indices.get("app-logs").mappings.dynamic, "strict");
    assert.deepEqual(es.users.get("triage_reader").roles, [ROLE]);
    assert.deepEqual(lines.slice(-4), ["ok: reader counts 2 records", "ok: reader cannot write", "ok: reader cannot create an index", "ok: reader cannot manage users"]);
    // seeding again replaces the index instead of adding a second copy
    await seed(settingsFrom(env(es.url)), records, quiet);
    assert.equal(es.indices.get("app-logs").docs.length, 2);
    assert.ok(!es.requests.some((r) => r.user === "triage_reader" && r.body && JSON.stringify(r.body).includes("elastic-pw")));
  } finally {
    await es.close();
  }
});

test("PII fields are stored for masking but not searchable; filter fields are exact keywords", () => {
  for (const f of ["userEmail", "clientIp"]) {
    assert.equal(MAPPING.properties[f].index, false, f);
    assert.equal(MAPPING.properties[f].doc_values, false, f); // doc values alone would still allow a search
  }
  for (const f of ["tenant_id", "service", "level", "errorCode"]) assert.equal(MAPPING.properties[f].type, "keyword", f);
});

test("a record with a field the mapping does not know stops the load", async () => {
  const es = await startFakeEs();
  try {
    await assert.rejects(seed(settingsFrom(env(es.url)), [...records, { ...records[0], secretField: "x" }], quiet), /1 documents rejected, first: strict_dynamic_mapping_exception/);
  } finally {
    await es.close();
  }
});

test("refuses settings that would give log-mcp more than read access", () => {
  assert.throws(() => settingsFrom({ ES_PASSWORD: "r" }), /ELASTIC_PASSWORD is not set/);
  assert.throws(() => settingsFrom({ ELASTIC_PASSWORD: "a" }), /ES_PASSWORD is not set/);
  assert.throws(() => settingsFrom({ ELASTIC_PASSWORD: "same", ES_PASSWORD: "same" }), /must differ/);
  assert.throws(() => settingsFrom({ ELASTIC_PASSWORD: "a", ES_PASSWORD: "r", ES_USERNAME: "elastic" }), /must not be elastic/);
  assert.throws(() => settingsFrom({ ELASTIC_PASSWORD: "a", ES_PASSWORD: "r", ES_INDEX: "*" }), /plain index name/);
});

test("a wrong superuser password is reported, not retried until the timeout", async () => {
  const es = await startFakeEs();
  try {
    await assert.rejects(seed(settingsFrom(env(es.url, { ELASTIC_PASSWORD: "wrong" })), records, quiet), /rejected ELASTIC_PASSWORD/);
  } finally {
    await es.close();
  }
});

// The mapping is strict, so a field the generator writes but the mapping lacks would make the whole load fail.
// Needs servers/log-mcp built (npm run setup does it).
test("every field the log generator writes is in the mapping, and the stack trace is stored but not searchable", () => {
  const dir = mkdtempSync(join(tmpdir(), "seed-fields-"));
  try {
    const out = join(dir, "logs.jsonl");
    execFileSync(process.execPath, [resolve(import.meta.dirname, "..", "servers", "log-mcp", "dist", "generate.js"), "--out", out], { stdio: "pipe" });
    const fields = new Set(readFileSync(out, "utf8").trim().split("\n").flatMap((l) => Object.keys(JSON.parse(l))));
    assert.ok(fields.has("stackTrace"));
    for (const f of fields) assert.ok(f in MAPPING.properties, `${f} is written by the generator but missing from the mapping`);
    assert.equal(MAPPING.properties.stackTrace.index, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
