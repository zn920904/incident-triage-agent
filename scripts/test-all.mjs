#!/usr/bin/env node
// Runs every test suite (the four servers, the orchestrator, the repo scripts) and prints one table.
// Exits 1 if any suite fails. No Docker or Jira account needed: npm run test:live in servers/log-mcp is separate.
//   npm run test:all
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SUITES = [
  ["log-mcp", join(REPO, "servers", "log-mcp")],
  ["docs-mcp", join(REPO, "servers", "docs-mcp")],
  ["jira-mcp", join(REPO, "servers", "jira-mcp")],
  ["email-mcp", join(REPO, "servers", "email-mcp")],
  ["orchestrator", join(REPO, "orchestrator")],
  ["repo scripts", REPO],
];

// node --test prints "# pass N" (TAP) or "ℹ pass N" (spec reporter, the default on a terminal)
const count = (out, word) => Number(new RegExp(`^(?:#|ℹ) ${word} (\\d+)`, "m").exec(out)?.[1] ?? NaN);

const rows = [];
for (const [name, dir] of SUITES) {
  process.stdout.write(`${name.padEnd(14)} ... `);
  const r = spawnSync("npm", ["test"], { cwd: dir, encoding: "utf8", shell: process.platform === "win32", maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout}\n${r.stderr}`;
  const pass = count(out, "pass");
  const fail = count(out, "fail");
  const ok = r.status === 0 && fail === 0 && pass > 0;
  rows.push({ name, pass, fail, ok });
  console.log(ok ? `${pass} passed` : `FAILED (exit ${r.status}, ${Number.isNaN(fail) ? "no summary" : `${fail} failed`})`);
  if (!ok) console.log(out.split("\n").filter((l) => /^not ok|✖|Error/.test(l)).slice(0, 20).join("\n"));
}
const total = rows.reduce((n, r) => n + (Number.isNaN(r.pass) ? 0 : r.pass), 0);
const failed = rows.filter((r) => !r.ok);
console.log(`\n${total} tests passed in ${rows.length - failed.length} of ${rows.length} suites${failed.length ? `; failed: ${failed.map((r) => r.name).join(", ")}` : ""}`);
process.exit(failed.length ? 1 : 0);
