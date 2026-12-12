// Protocol hygiene test for log-mcp.
// stdout is the MCP protocol on stdio: any other line (a console.log, a banner, a stray
// warning) reaches the client as a broken message. This test starts the server the way a
// client does, with a minimal environment, and requires every stdout line to be JSON-RPC.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "log-mcp-stdout-"));
const logFile = join(dir, "app-logs.jsonl");
execFileSync(process.execPath, [join(ROOT, "dist", "generate.js"), "--out", logFile], { stdio: "pipe" }); // fresh synthetic logs
const serverEnv = { LOG_FILE: logFile, LOG_AUDIT_FILE: join(dir, "audit.jsonl") };

test("stdout carries only JSON-RPC messages", async () => {
  // A client passes PATH, HOME and the like, not the developer's shell: only what the server needs is added
  const env = { ...getDefaultEnvironment(), MCP_LOG_FILE: "off", ...serverEnv };
  const child = spawn(process.execPath, [join(ROOT, "dist", "index.js")], { env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));

  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdout-check", version: "1.0.0" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list" });
  send({ id: 3, method: "tools/call", params: { name: "get_tenant_risk", arguments: {} } });

  const deadline = Date.now() + 10_000;
  while (!/"id":3[,}]/.test(out) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  child.stdin.end();
  child.kill();

  const lines = out.split("\n").filter((l) => l.trim() !== "");
  assert.ok(lines.length >= 3, `expected 3 responses, got ${lines.length}; stderr: ${err.slice(0, 300)}`);
  for (const line of lines) {
    let msg;
    assert.doesNotThrow(() => (msg = JSON.parse(line)), `not JSON on stdout: ${line.slice(0, 120)}`);
    assert.equal(msg.jsonrpc, "2.0", `not a JSON-RPC message: ${line.slice(0, 120)}`);
  }
  const ids = lines.map((l) => JSON.parse(l).id);
  assert.deepEqual(ids.filter((id) => id !== undefined), [1, 2, 3]);
  assert.ok(!lines.some((l) => JSON.parse(l).error), "a request failed");
  const call = JSON.parse(lines.find((l) => JSON.parse(l).id === 3));
  assert.notEqual(call.result.isError, true, call.result.content?.[0]?.text);
});
