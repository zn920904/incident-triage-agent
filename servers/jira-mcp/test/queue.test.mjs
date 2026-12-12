// get_queue_health against the in-memory mock project: counts by priority, past-target issues, label filter.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PRIORITY_TARGET_HOURS } from "../dist/sla.js";

for (const k of ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"]) delete process.env[k]; // mock mode only
const ROOT = resolve(import.meta.dirname, "..");
const json = (res) => JSON.parse(res.content[0].text);
let client;
const call = (name, args = {}) => client.callTool({ name, arguments: args });

before(async () => {
  client = new Client({ name: "queue-test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], env: { ...process.env, JIRA_PROJECT_KEY: "INC", MCP_LOG_FILE: "off" }, stderr: "pipe" }));
});
after(() => client?.close());

test("targets per priority are the strictest the SLA policy gives", () => {
  assert.deepEqual(PRIORITY_TARGET_HOURS, { Highest: 4, High: 8, Medium: 24, Low: 72, Lowest: 168 });
});

test("get_queue_health counts the seeded unresolved bugs by priority and dates the result", async () => {
  const before = Date.now();
  const r = json(await call("get_queue_health"));
  assert.equal(r.mode, "mock");
  assert.ok(Date.parse(r.as_of) >= before - 1000);
  assert.equal(r.issueType, "Bug"); // tasks and stories are not incidents
  assert.equal(r.open_total, 3); // INC-4 High, INC-5 Highest, INC-6 Medium
  assert.deepEqual(r.open_by_priority, { Highest: 1, High: 1, Medium: 1, Low: 0, Lowest: 0 });
  assert.ok(!("truncated" in r));
});

test("issues older than their target are listed, most overdue first", async () => {
  const r = json(await call("get_queue_health"));
  for (const i of r.past_target) assert.ok(i.ageHours > i.targetHours, `${i.key} is not overdue`);
  const over = r.past_target.map((i) => i.ageHours - i.targetHours);
  assert.deepEqual(over, [...over].sort((a, b) => b - a));
  assert.equal(r.past_target_count, r.past_target.length);
  assert.equal(r.oldest_open.key, "INC-4"); // seeded first
});

// Writes take two calls: a preview that returns a confirm token, then the same arguments with that token
const previewThenWrite = async (call, name, args) => {
  const preview = await call(name, args);
  const token = preview.content[0].text.match(/confirm: "([^"]+)"/)?.[1];
  if (!token) return preview; // refused before a token was issued
  return call(name, { ...args, confirm: token });
};

test("a new bug is counted at once and is not overdue", async () => {
  const created = json(await previewThenWrite(call, "create_bug", { summary: "Queue health test bug", description: "Created by the queue health test", priority: "Low", labels: ["tenant-q"] })).created;
  const r = json(await call("get_queue_health", { label: "tenant-q" }));
  assert.equal(r.label, "tenant-q");
  assert.equal(r.open_total, 1);
  assert.equal(r.open_by_priority.Low, 1);
  assert.equal(r.past_target_count, 0);
  assert.equal(r.oldest_open.key, created.key);
});

test("issueType narrows or widens what is counted", async () => {
  const tasks = json(await call("get_queue_health", { issueType: "Task" }));
  assert.equal(tasks.issueType, "Task");
  assert.equal(tasks.open_total, 0); // the mock project holds Bugs only
  const all = json(await call("get_queue_health", { issueType: "all" }));
  assert.equal(all.issueType, "all");
  assert.ok(all.open_total >= 3);
});

test("get_queue_health is read-only and rejects labels with spaces", async () => {
  const { tools } = await client.listTools();
  assert.equal(tools.find((t) => t.name === "get_queue_health").annotations.readOnlyHint, true);
  const bad = await call("get_queue_health", { label: "tenant a" });
  assert.equal(bad.isError, true);
});
