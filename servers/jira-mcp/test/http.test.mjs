// HTTP transport tests for jira-mcp: auth, same tools as stdio, one mock Jira shared by all sessions, Host header, startup errors,
// and that src/shared/http-transport.ts is an unedited copy of shared/http-transport.ts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const ROOT = resolve(import.meta.dirname, "..");
const KEY = "test-key-jira-mcp";
const dir = mkdtempSync(join(tmpdir(), "jira-mcp-http-"));
const testEnv = { JIRA_PROJECT_KEY: "INC" };
const unsetEnv = ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"]; // no credentials: mock mode, never Jira Cloud
for (const k of unsetEnv) delete process.env[k]; // also for the spawned entry points
const childEnv = () => ({ ...process.env, ...testEnv }); // env for spawned entry points

let base, server, app;
before(async () => {
  Object.assign(process.env, testEnv); // setup() reads its config from process.env
  for (const k of unsetEnv) delete process.env[k];
  const { setup, NAME, VERSION } = await import("../dist/setup.js");
  const { createHttpApp } = await import("../dist/shared/http-transport.js");
  const { register } = await setup();
  app = createHttpApp({ name: NAME, version: VERSION, register }, { host: "127.0.0.1", port: 0, apiKey: KEY, rateLimitPerMinute: 1000 });
  await new Promise((r) => { server = app.app.listen(0, "127.0.0.1", r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await app.closeAll();
  await new Promise((r) => server.close(r));
});

async function connect() {
  const client = new Client({ name: "http-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { "x-api-key": KEY } } });
  await client.connect(transport);
  return { client, transport };
}
async function disconnect({ client, transport }) { // DELETE first: client.close() alone leaves the server session open
  await transport.terminateSession();
  await client.close();
}
const json = (res) => JSON.parse(res.content[0].text);

test("the shared transport is an unedited copy of shared/http-transport.ts", () => {
  const copy = readFileSync(join(ROOT, "src", "shared", "http-transport.ts"), "utf8");
  const source = readFileSync(join(ROOT, "..", "..", "shared", "http-transport.ts"), "utf8");
  assert.match(copy, /^\/\/ GENERATED from shared\/http-transport\.ts/);
  assert.equal(copy.slice(copy.indexOf("\n") + 1), source, 'run "npm run sync-shared" in the repo root');
});

test("missing and wrong keys get the same 401; health needs no key", async () => {
  const post = (headers) => fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
  const none = await post({});
  const wrong = await post({ "x-api-key": "wrong" });
  assert.equal(none.status, 401);
  assert.equal(wrong.status, 401);
  assert.deepEqual(await none.json(), await wrong.json());
  const health = await fetch(`${base}/health`);
  assert.equal((await health.json()).server, "jira-mcp");
  assert.equal(health.headers.get("x-powered-by"), null);
});

test("HTTP serves the same tools as stdio", async () => {
  const http = await connect();
  const viaHttp = (await http.client.listTools()).tools.map((t) => t.name).sort();
  await disconnect(http);
  const stdio = new Client({ name: "stdio-test", version: "1.0.0" });
  await stdio.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], env: childEnv(), stderr: "ignore" }));
  const viaStdio = (await stdio.listTools()).tools.map((t) => t.name).sort();
  await stdio.close();
  assert.deepEqual(viaHttp, viaStdio);
  assert.equal(viaHttp.length, 6);
});

test("a read-only call works over HTTP", async () => {
  const c = await connect();
  const res = await c.client.callTool({ name: "get_sla_targets", arguments: { tenantTier: "enterprise", impact: "outage" } });
  assert.ok(!res.isError, res.content?.[0]?.text);
  assert.equal(json(res).rules[0].priority, "Highest");
  await disconnect(c);
});

// Writes take two calls: a preview that returns a confirm token, then the same arguments with that token
const previewThenWrite = async (call, name, args) => {
  const preview = await call(name, args);
  const token = preview.content[0].text.match(/confirm: "([^"]+)"/)?.[1];
  if (!token) return preview; // refused before a token was issued
  return call(name, { ...args, confirm: token });
};

test("all sessions share one Jira client: a bug filed in one session is found from another", async () => {
  const a = await connect();
  const b = await connect();
  const created = json(await previewThenWrite((name, args) => a.client.callTool({ name, arguments: args }), "create_bug", { summary: "HTTP shared state check", description: "Filed by session A over HTTP", tenantTier: "starter", impact: "minor" }));
  assert.equal(created.mode, "mock");
  const found = json(await b.client.callTool({ name: "search_issues", arguments: { text: "HTTP shared state check" } }));
  assert.ok(found.issues.some((i) => i.key === created.created.key));
  await disconnect(a);
  await disconnect(b);
});

test("a foreign Host header is refused (DNS rebinding protection)", async () => {
  const status = await new Promise((resolve, reject) => {
    const req = request(`${base}/mcp`, { method: "POST", headers: { host: "evil.example", "x-api-key": KEY, "content-type": "application/json" } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end("{}");
  });
  assert.equal(status, 403);
});

test("startup fails with exit code 1 on a busy port, and on a public host without a key", async () => {
  const run = (env) => new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, "dist", "http.js")], { env: { ...childEnv(), ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.on("exit", (code) => resolve({ code, out }));
  });
  const blocker = createServer();
  await new Promise((r) => blocker.listen(0, "127.0.0.1", r));
  const busy = await run({ PORT: String(blocker.address().port), MCP_API_KEY: "" });
  await new Promise((r) => blocker.close(r));
  assert.equal(busy.code, 1);
  assert.match(busy.out, /already in use/);
  assert.doesNotMatch(busy.out, /listening on/);
  const open = await run({ HOST: "0.0.0.0", PORT: "0", MCP_API_KEY: "" });
  assert.equal(open.code, 1);
  assert.match(open.out, /MCP_API_KEY or MCP_API_KEYS is required/);
});
