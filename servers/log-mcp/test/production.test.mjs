// Production behaviour of log-mcp: structured logs without PII, caller identity in logs and the audit file,
// dependency health, start-up validation, and the shared observability building blocks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const dir = mkdtempSync(join(tmpdir(), "log-mcp-prod-"));
const logFile = join(dir, "app-logs.jsonl");
const auditFile = join(dir, "audit.jsonl");
const serverLog = join(dir, "server.log");
execFileSync(process.execPath, [join(import.meta.dirname, "..", "dist", "generate.js"), "--out", logFile], { stdio: "pipe" });
const testEnv = { LOG_FILE: logFile, LOG_AUDIT_FILE: auditFile };
const childEnv = () => ({ ...process.env, ...testEnv });
Object.assign(process.env, testEnv, { MCP_LOG_FILE: serverLog }); // read by dist/runtime.js when the HTTP tests import it
const RAW_TOOL = "get_error_summary", RAW_ARGS = { tenantId: "tenant-a" };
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

// ── shared building blocks (one copy is tested here; the drift tests keep the other copies identical) ──
test("argsForLog keeps IDs, tenants, numbers and allow-listed names; hides free text", async () => {
  const { argsForLog } = await import("../dist/shared/observability.js");
  assert.deepEqual(
    argsForLog({ tenantId: "tenant-a", key: "INC-7", draftId: "DFT-1A2B3C4D", limit: 20, text: "alice@example.com failed", service: "webhooks", flag: true }, ["service"]),
    { tenantId: "tenant-a", key: "INC-7", draftId: "DFT-1A2B3C4D", limit: 20, text: "(hidden)", service: "webhooks", flag: true });
});

test("parseApiKeys reads name=key pairs and refuses malformed entries", async () => {
  const { parseApiKeys } = await import("../dist/shared/http-transport.js");
  assert.deepEqual(parseApiKeys(" alice=alice-key-123 , triage-bot=bot-key-4567 "), [{ name: "alice", key: "alice-key-123" }, { name: "triage-bot", key: "bot-key-4567" }]);
  assert.deepEqual(parseApiKeys(undefined), []);
  assert.throws(() => parseApiKeys("alice"), /name=key/);
  assert.throws(() => parseApiKeys("alice=short"), /at least 8/);
  assert.throws(() => parseApiKeys("a b=long-enough-key"), /name=key/);
});

test("loadRuntimeConfig reports every problem at once and applies defaults", async () => {
  const { loadRuntimeConfig } = await import("../dist/shared/observability.js");
  assert.throws(() => loadRuntimeConfig("x", "/tmp/x.log", { LOG_LEVEL: "loud", TOOL_RATE_LIMIT_PER_MINUTE: "0", A: "-1" }, { A: 5 }),
    (e) => /LOG_LEVEL/.test(e.message) && /TOOL_RATE_LIMIT_PER_MINUTE/.test(e.message) && /A must be/.test(e.message));
  const c = loadRuntimeConfig("x", "/tmp/x.log", { MCP_LOG_FILE: "off" }, { A: 5 });
  assert.deepEqual([c.logFile, c.toolCallsPerMinute, c.settings.A, c.logLevel], [undefined, 30, 5, "info"]);
});

test("logged(): per-caller rate limit, caller available to the handler, internal_error for surprises", async () => {
  const { createLogger, createToolRuntime, currentCaller, TTLCache } = await import("../dist/shared/observability.js");
  const lines = [];
  let t = 0;
  const rt = createToolRuntime({ logger: createLogger({ server: "t", write: (l) => lines.push(JSON.parse(l)) }), limitFor: () => 2, now: () => t });
  const tool = rt.logged("demo", async () => ({ content: [{ type: "text", text: currentCaller() }] }));
  const as = (name) => ({ authInfo: { clientId: name } });
  assert.equal((await tool({}, as("alice"))).content[0].text, "alice");
  await tool({}, as("alice"));
  const limited = await tool({}, as("alice"));
  assert.equal(JSON.parse(limited.content[0].text).error, "rate_limited");
  assert.equal((await tool({}, as("triage-bot"))).isError, undefined, "another caller is not blocked");
  assert.equal((await tool({}, undefined)).content[0].text, "stdio");
  t = 60_000;
  assert.equal((await tool({}, as("alice"))).isError, undefined, "the window resets");
  const boom = rt.logged("boom", async () => { throw new Error("db at 10.0.0.5 refused"); });
  const r = await boom({}, as("alice"));
  assert.equal(JSON.parse(r.content[0].text).error, "internal_error");
  assert.doesNotMatch(r.content[0].text, /10\.0\.0\.5/);
  assert.ok(lines.some((e) => e.message === "tool_call_error" && /10\.0\.0\.5/.test(e.error) && e.caller === "alice"));
  const c = new TTLCache(() => t);
  c.set("k", 1, 10);
  assert.equal(c.get("k"), 1);
  t += 10;
  assert.equal(c.get("k"), undefined);
  assert.deepEqual(c.stats(), { entries: 0, hits: 1, misses: 1 });
});

// ── log-mcp ─────────────────────────────────────────────────────
test("stdio: search text is hidden in the server log; the audit line records the caller", async () => {
  const s = await startStdio();
  try {
    assert.ok(!(await s.call("search_logs", { tenantId: "tenant-a", text: "jane.doe@acme.example", sinceMinutes: 10080 })).isError);
  } finally { await s.client.close(); }
  const start = s.logs().find((e) => e.message === "tool_call_start" && e.tool === "search_logs");
  assert.equal(start.args.text, "(hidden)");
  assert.equal(start.args.tenantId, "tenant-a");
  assert.equal(start.caller, "stdio");
  assert.ok(!readFileSync(s.logFile, "utf8").includes("jane.doe@acme.example"));
  assert.equal(readJsonl(auditFile).at(-1).caller, "stdio");
});

test("http: the API key's name is the caller in the server log and the audit file; health checks the log source", async () => {
  const h = await startHttp();
  try {
    const bot = await h.connect("bot-key-4567");
    assert.ok(!(await bot.call("get_error_summary", { tenantId: "tenant-b" })).isError);
    await bot.close();
    const res = await fetch(`${h.base}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "healthy");
    assert.equal(body.auth, "api-key (2 keys)"); // count only, never names or keys
    assert.equal(body.checks.log_source.ok, true);
    assert.doesNotMatch(JSON.stringify(body), /alice|triage-bot|key-/);
  } finally { await h.stop(); }
  const audit = readJsonl(auditFile).at(-1);
  assert.deepEqual([audit.caller, audit.tenantId], ["triage-bot", "tenant-b"]);
  // the server log is written through a stream: wait for the line (up to 2 s) instead of reading once
  const logged = () => readJsonl(serverLog).some((e) => e.message === "tool_call_success" && e.tool === "get_error_summary" && e.caller === "triage-bot");
  for (let i = 0; i < 40 && !logged(); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(logged());
});

test("http: a malformed MCP_API_KEYS stops the server before it listens", () => {
  const r = runToExit("http.js", { PORT: "0", MCP_API_KEYS: "alice" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /MCP_API_KEYS entries look like name=key/);
  assert.doesNotMatch(r.stderr, /server_started/);
});
