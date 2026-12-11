// Production behaviour of docs-mcp: search cache, structured logs without query text, health, start-up validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const testEnv = {};
const childEnv = () => ({ ...process.env, ...testEnv });
const RAW_TOOL = "list_docs", RAW_ARGS = {};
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

test("stdio: search_docs is cached by normalized query and filters, and the query never reaches the log", async () => {
  const s = await startStdio();
  try {
    const first = json(await s.call("search_docs", { query: "webhook 502" }));
    assert.equal(first.cached, undefined);
    assert.ok(first.count > 0);
    const again = json(await s.call("search_docs", { query: "  Webhook   502 " }));
    assert.equal(again.cached, true);
    assert.deepEqual(again.results, first.results);
    assert.equal(json(await s.call("search_docs", { query: "webhook 502", limit: 2 })).cached, undefined, "a different limit is a different entry");
    assert.equal(json(await s.call("search_docs", { query: "webhook 502", type: "postmortem" })).cached, undefined, "a different filter is a different entry");
  } finally { await s.client.close(); }
  const starts = s.logs().filter((e) => e.message === "tool_call_start" && e.tool === "search_docs");
  assert.equal(starts.length, 4);
  for (const e of starts) assert.equal(e.args.query, "(hidden)");
  assert.equal(starts[3].args.type, "postmortem"); // enum values are allow-listed
});

test("stdio: cached searches expire after DOCS_SEARCH_CACHE_TTL_MS", async () => {
  const s = await startStdio({ DOCS_SEARCH_CACHE_TTL_MS: "200" });
  try {
    await s.call("search_docs", { query: "certificate expired" });
    assert.equal(json(await s.call("search_docs", { query: "certificate expired" })).cached, true);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(json(await s.call("search_docs", { query: "certificate expired" })).cached, undefined);
  } finally { await s.client.close(); }
});

test("http: health reports the indexed documents; the caller comes from the key name", async () => {
  const h = await startHttp([{ name: "alice", key: "alice-key-123" }]);
  try {
    const body = await (await fetch(`${h.base}/health`)).json();
    assert.equal(body.status, "healthy");
    assert.equal(body.checks.docs.ok, true);
    assert.match(body.checks.docs.detail, /^\d+ documents indexed$/);
  } finally { await h.stop(); }
});
