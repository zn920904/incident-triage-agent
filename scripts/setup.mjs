#!/usr/bin/env node
// One-command setup: installs and builds the four servers and the orchestrator, then generates the sample logs.
// Needs only Node 22+ and npm: no Docker, no Jira account (the demo runs Jira in mock mode).
//   npm run setup
//   node scripts/setup.mjs --ci   install with "npm ci" (exactly the versions in each package-lock.json), as CI does
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVERS = ["log-mcp", "docs-mcp", "jira-mcp", "email-mcp"];
const INSTALL = process.argv.includes("--ci") ? ["ci", "--no-audit", "--no-fund"] : ["install", "--no-audit", "--no-fund"];

const major = Number(process.versions.node.split(".")[0]);
if (major < 22) {
  console.error(`setup: Node 22 or newer is needed (this is ${process.version})`);
  process.exit(1);
}

function run(dir, args) {
  const where = dir.replace(REPO + "/", "") || ".";
  console.log(`\n> ${where}: npm ${args.join(" ")}`);
  // shell on Windows only, where npm is npm.cmd
  const r = spawnSync("npm", args, { cwd: dir, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) {
    console.error(`setup: "npm ${args.join(" ")}" failed in ${where}`);
    process.exit(r.status ?? 1);
  }
}

for (const s of SERVERS) {
  const dir = join(REPO, "servers", s);
  run(dir, INSTALL);
  run(dir, ["run", "build"]);
}
run(join(REPO, "orchestrator"), INSTALL);
run(join(REPO, "servers", "log-mcp"), ["run", "generate"]); // the last 7 days of sample logs, ending now

console.log(`
setup done. Next:
  npm run demo            triage a single-tenant incident (tenant-a webhooks 502)
  npm run demo:platform   triage a platform-wide incident (payments 500 in every tenant)
  npm run test:all        run every test suite`);
