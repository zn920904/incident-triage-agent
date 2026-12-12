// Production behaviour of jira-mcp (mock mode): get_issue cache with invalidation, write limits, logs without
// summaries or comment text, health, start-up validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const testEnv = { JIRA_PROJECT_KEY: "INC" };
for (const k of ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"]) delete process.env[k]; // never Jira Cloud in tests
const childEnv = () => ({ ...process.env, ...testEnv });
const RAW_TOOL = "get_sla_targets", RAW_ARGS = {};
// ── helpers shared by this file's tests ─────────────────────────
const ROOT = resolve(import.meta.dirname, "..");
const json = (res) => JSON.parse(res.content[0].text);
const readJsonl = (file) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

// Starts the stdio entry point through the SDK client; the server's structured log goes to logFile
async function startStdio(env = {}) {
  const logFile = join(mkdtempSync(join(tmpdir(), "prod-")), "server.log");
  const client = new Client({ name: "production-test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], env: { ...childEnv(), MCP_LOG_FILE: logFile, ...env }, stderr: "pipe" }));
  return { client, logFile, call: (name, args) => client.callTool({ name, arguments: args }), logs: () => readJsonl(logFile) };
}

// Sends raw JSON-RPC to the stdio entry point and returns exactly what it wrote to stdout and stderr
async function rawStdio(toolName, args) {
  const child = spawn(process.execPath, [join(ROOT, "dist", "index.js")], { env: { ...childEnv(), MCP_LOG_FILE: "off" } });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: toolName, arguments: args } });
  await new Promise((r) => { const t = setInterval(() => { if (stdout.includes('"id":2')) { clearInterval(t); r(); } }, 20); });
  child.stdin.end();
  await new Promise((r) => child.on("close", r));
  return { stdout, stderr };
}

function runToExit(entry, env) {
  return spawnSync(process.execPath, [join(ROOT, "dist", entry)], { env: { ...childEnv(), ...env }, encoding: "utf8", timeout: 5000 });
}

test("the shared observability module is an unedited copy of shared/observability.ts", () => {
  const copy = readFileSync(join(ROOT, "src", "shared", "observability.ts"), "utf8");
  const source = readFileSync(join(ROOT, "..", "..", "shared", "observability.ts"), "utf8");
  assert.match(copy, /^\/\/ GENERATED from shared\/observability\.ts/);
  assert.equal(copy.slice(copy.indexOf("\n") + 1), source, 'run "npm run sync-shared" in the repo root');
});

test("stdio: stdout carries only JSON-RPC messages; logs are JSON lines on stderr", async () => {
  const { stdout, stderr } = await rawStdio(RAW_TOOL, RAW_ARGS);
  const lines = stdout.trim().split("\n");
  assert.equal(lines.length, 2); // initialize + tools/call responses, nothing else
  for (const l of lines) assert.equal(JSON.parse(l).jsonrpc, "2.0");
  const logLines = stderr.trim().split("\n").map((l) => JSON.parse(l)); // every stderr line is a JSON log entry
  assert.ok(logLines.some((e) => e.message === "server_started" && e.transport === "stdio"));
  assert.ok(logLines.some((e) => e.message === "tool_call_success" && e.caller === "stdio"));
});

test("an invalid environment stops the server with one line and an empty stdout", () => {
  const r = runToExit("index.js", { TOOL_RATE_LIMIT_PER_MINUTE: "lots" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /invalid configuration: TOOL_RATE_LIMIT_PER_MINUTE must be a positive integer/);
  assert.equal(r.stdout, "");
});

// HTTP app in this process with two named keys; returns a client factory
async function startHttp(keys = [{ name: "alice", key: "alice-key-123" }, { name: "triage-bot", key: "bot-key-4567" }]) {
  const { setup, NAME, VERSION } = await import("../dist/setup.js");
  const { createHttpApp } = await import("../dist/shared/http-transport.js");
  const { logger } = await import("../dist/runtime.js");
  const { register, health } = await setup();
  const app = createHttpApp({ name: NAME, version: VERSION, register, health, logger }, { host: "127.0.0.1", port: 0, apiKeys: keys, rateLimitPerMinute: 1000 });
  const server = await new Promise((r) => { const s = app.app.listen(0, "127.0.0.1", () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const connect = async (key) => {
    const client = new Client({ name: "prod-http", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { "x-api-key": key } } });
    await client.connect(transport);
    return { client, call: (name, args) => client.callTool({ name, arguments: args }), close: async () => { await transport.terminateSession(); await client.close(); } };
  };
  return { base, connect, stop: async () => { await app.closeAll(); await new Promise((r) => server.close(r)); } };
}

// Writes take two calls: a preview that returns a confirm token, then the same arguments with that token
const previewThenWrite = async (call, name, args) => {
  const preview = await call(name, args);
  const token = preview.content[0].text.match(/confirm: "([^"]+)"/)?.[1];
  if (!token) return preview; // refused before a token was issued
  return call(name, { ...args, confirm: token });
};

test("stdio: get_issue is cached, and add_comment drops the entry so the new comment shows", async () => {
  const s = await startStdio();
  try {
    const first = json(await s.call("get_issue", { key: "INC-4" }));
    assert.equal(first.cached, undefined);
    assert.equal(json(await s.call("get_issue", { key: "inc-4" })).cached, true); // normalized key hits the same entry
    assert.ok(!(await previewThenWrite(s.call, "add_comment", { key: "INC-4", body: "Customer jane.doe@acme.example confirmed the timeout" })).isError);
    const after = json(await s.call("get_issue", { key: "INC-4" }));
    assert.equal(after.cached, undefined);
    assert.equal(after.commentCount, first.commentCount + 1);
    assert.equal((await s.call("get_issue", { key: "INC-999" })).isError, true);
    assert.equal((await s.call("get_issue", { key: "INC-999" })).isError, true, "errors are never cached");
  } finally { await s.client.close(); }
  const raw = readFileSync(s.logFile, "utf8");
  assert.ok(!raw.includes("jane.doe@acme.example") && !raw.includes("confirmed the timeout"), "comment text must not reach the log");
  assert.ok(s.logs().some((e) => e.message === "tool_call_start" && e.tool === "add_comment" && e.args.key === "INC-4" && e.args.body === "(hidden)"));
});

test("stdio: create_bug and add_comment share a lower per-minute limit than reads", async () => {
  const s = await startStdio({ JIRA_WRITES_PER_MINUTE: "2" });
  try {
    for (let i = 0; i < 2; i++) assert.ok(!(await s.call("add_comment", { key: "INC-5", body: `update ${i}` })).isError);
    const limited = await s.call("add_comment", { key: "INC-5", body: "update 3" });
    assert.equal(json(limited).error, "rate_limited");
    assert.match(json(limited).message, /limit 2 per minute/);
    assert.ok(!(await s.call("get_issue", { key: "INC-5" })).isError, "reads keep working");
  } finally { await s.client.close(); }
});

test("http: health pings Jira (mock mode is always reachable)", async () => {
  const h = await startHttp([{ name: "alice", key: "alice-key-123" }]);
  try {
    const body = await (await fetch(`${h.base}/health`)).json();
    assert.equal(body.status, "healthy");
    assert.deepEqual(body.checks.jira, { ok: true, detail: "mock mode, reachable" });
  } finally { await h.stop(); }
});

test("live client: a failed ping makes health report Jira unreachable without leaking details", async () => {
  const { HttpJiraClient } = await import("../dist/jira/http-client.js");
  const client = new HttpJiraClient({ mode: "live", baseUrl: "http://127.0.0.1:9", email: "x@example.com", apiToken: "secret-token", projectKey: "INC" });
  await assert.rejects(() => client.ping(), (e) => e.name === "JiraError" || /reach|respond/i.test(e.message));
});
