// --log-source: which settings reach Log-MCP, and a full scripted triage against Elasticsearch (the in-memory
// stand-in from servers/log-mcp/test-support, so no Docker). The end-to-end tests need the built servers and the
// generated logs: run npm run setup first.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { logMcpEnv } from "../lib/log-source.mjs";
import { startFakeEs } from "../../servers/log-mcp/test-support/fake-es.mjs";

const REPO = resolve(import.meta.dirname, "..", "..");
const TRIAGE = join(REPO, "orchestrator", "triage.mjs");
const LOGS = join(REPO, "data", "generated", "app-logs.jsonl");
const built = ["log-mcp", "docs-mcp", "jira-mcp", "email-mcp"].every((s) => existsSync(join(REPO, "servers", s, "dist", "index.js")));
const ready = built && existsSync(LOGS) ? false : "build the servers and generate the logs first: npm run setup";

let dir;
before(() => { dir = mkdtempSync(join(tmpdir(), "log-source-")); });
after(() => rmSync(dir, { recursive: true, force: true }));

const envFile = (body) => { const f = join(dir, `${Math.random()}.env`); writeFileSync(f, body); return f; };

test("Log-MCP's environment for each log source; only the Elasticsearch settings are taken from the file", () => {
  const base = { PATH: "/bin" };
  assert.equal(logMcpEnv("jsonl", base, "/nowhere"), base);
  assert.deepEqual(logMcpEnv("oci", base, "/nowhere"), { PATH: "/bin", LOG_SOURCE: "oci" });
  const f = envFile("LOG_SOURCE=jsonl\nES_URL=http://127.0.0.1:9200\nES_USERNAME=triage_reader\nES_PASSWORD=pw\nJIRA_API_TOKEN=secret\nELASTIC_PASSWORD=su\n");
  assert.deepEqual(logMcpEnv("elk", base, f), { PATH: "/bin", ES_URL: "http://127.0.0.1:9200", ES_USERNAME: "triage_reader", ES_PASSWORD: "pw", LOG_SOURCE: "elk" });
  assert.throws(() => logMcpEnv("elk", base, join(dir, "missing.env")), /needs .*missing\.env.*npm run seed-elk/);
  assert.throws(() => logMcpEnv("elk", base, envFile("ES_URL=http://127.0.0.1:9200\n")), /no ES_PASSWORD/);
  assert.throws(() => logMcpEnv("splunk", base, "/nowhere"), /one of jsonl, elk, oci/);
});

const run = (args) => new Promise((done) => {
  const child = spawn(process.execPath, [TRIAGE, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  child.on("close", (code) => done({ code, out }));
});

test("npm run demo:elk triages from Elasticsearch, with the same result as the file", { skip: ready }, async () => {
  const es = await startFakeEs();
  es.load("app-logs", readFileSync(LOGS, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)), { username: "triage_reader", password: "reader-pw" });
  try {
    const f = envFile(`ES_URL=${es.url}\nES_USERNAME=triage_reader\nES_PASSWORD=reader-pw\n`);
    const [viaEs, viaFile] = await Promise.all([run(["--log-source", "elk", "--log-env", f]), run([])]);
    assert.equal(viaEs.code, 0, viaEs.out);
    assert.match(viaEs.out, /connected log-mcp via stdio, log source elk/);
    assert.ok((viaEs.out.match(/"source": "elasticsearch"/g) ?? []).length >= 4, "every log result came from Elasticsearch");
    assert.ok(!viaEs.out.includes("reader-pw"), "the password is never printed");
    const verdict = (o) => o.match(/^Classification: (.*)$/m)?.[1].replace(/"lastSeenMinutesAgo":\d+/, "");
    assert.equal(verdict(viaEs.out), verdict(viaFile.out));
    assert.match(viaEs.out, /Done in 13 tool calls\. Jira key: INC-7\. Nothing was sent\./);
    assert.ok(es.requests.every((r) => r.user === "triage_reader"), "the demo connects as the read-only user");
  } finally {
    await es.close();
  }
});

test("with Elasticsearch stopped, the demo says so and stops", { skip: ready }, async () => {
  const port = await new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
  const f = envFile(`ES_URL=http://127.0.0.1:${port}\nES_PASSWORD=reader-pw\n`);
  const { code, out } = await run(["--log-source", "elk", "--log-env", f]);
  assert.equal(code, 1);
  assert.match(out, /ERROR: Elasticsearch is not reachable at http:\/\/127\.0\.0\.1:\d+\. Start it with "docker compose up -d"/);
  assert.match(out, /Log-MCP is required to triage\. Stopping\./);
});

test("the demo against the OCI Logging mock shows the LQL that ran", { skip: ready }, async () => {
  const { code, out } = await run(["--log-source", "oci"]);
  assert.equal(code, 0, out);
  assert.match(out, /"source": "oci-logging-mock", "nativeQuery": "search \\"triage\/app-logs\\" \| where data\.tenant_id = 'tenant-a'/);
});
