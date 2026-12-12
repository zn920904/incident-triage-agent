#!/usr/bin/env node
// Installs the four triage servers (log-mcp, docs-mcp, jira-mcp, email-mcp) into MCP client configs:
// Claude Desktop, Claude Code, Cursor and VS Code.
//
// Rules:
//   - Dry run by default: it prints what it would do. --write changes files.
//   - Only its own four entries change. Every other server and setting is copied as it was. An entry that
//     already exists keeps its own "env" (settings the person added, such as DOCS_BASE_URL): the installer
//     writes no env of its own, and never drops one.
//   - A file that is not valid JSON (or not a JSON object) is refused, with the parser's message; nothing is written.
//   - Before a write, the old file is copied to <file>.bak-<time>; an older backup is never replaced.
//   - Writes go to a temporary file that is renamed into place, so a client never reads half a file.
//   - Entries use absolute paths (this Node and each server's dist/index.js): a desktop app does not have your
//     shell's PATH. No secrets: jira-mcp reads its token from servers/jira-mcp/.env, and the entry holds only
//     that file's path.
//   - --check reads each file back and starts every entry exactly as written, with a client's minimal
//     environment, then lists its tools.
//
// Usage (from the repo root; build the servers first):
//   node scripts/install.mjs [--home <dir>] [--project <dir>] [--client <name>]... [--write] [--check] [--uninstall]
// Practise with --home and --project pointing at throwaway folders (scripts/lab-home.sh makes one).

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const SERVERS = ["log-mcp", "docs-mcp", "jira-mcp", "email-mcp"];
export const ENV_FILE_SERVERS = ["log-mcp", "jira-mcp"];
export const CLIENTS = ["claude-desktop", "claude-code", "cursor", "vscode"];

/** The entry for each server: absolute paths, no secrets. */
export function entries(repo = REPO, node = process.execPath) {
  return Object.fromEntries(SERVERS.map((s) => {
    const index = join(repo, "servers", s, "dist", "index.js");
    // log-mcp (Elasticsearch reader) and jira-mcp load credentials from their own .env; the config file
    // holds only the path to it, and the file may be absent (both servers then run on local data)
    const args = ENV_FILE_SERVERS.includes(s) ? [`--env-file-if-exists=${join(repo, "servers", s, ".env")}`, index] : [index];
    return [s, { command: node, args }];
  }));
}

/** Where each client keeps its servers, and under which key. Check the client's docs: these change between versions. */
export function targets(home, project, platform = process.platform, repo = REPO, node = process.execPath) {
  const base = entries(repo, node);
  const stdio = Object.fromEntries(Object.entries(base).map(([k, v]) => [k, { type: "stdio", ...v }]));
  const desktop = platform === "darwin" ? join(home, "Library", "Application Support", "Claude")
    : platform === "win32" ? join(home, "AppData", "Roaming", "Claude")
    : join(home, ".config", "Claude");
  return [
    { client: "claude-desktop", file: join(desktop, "claude_desktop_config.json"), key: "mcpServers", entries: base },
    { client: "claude-code", file: join(project, ".mcp.json"), key: "mcpServers", entries: stdio },
    { client: "cursor", file: join(home, ".cursor", "mcp.json"), key: "mcpServers", entries: base },
    { client: "vscode", file: join(project, ".vscode", "mcp.json"), key: "servers", entries: stdio },
  ];
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Pure: given the current file content (null when there is no file), what would change.
 * status: refused | same | absent | change. Only cfg[key][<our server>] is ever touched.
 */
export function plan(current, t, uninstall = false) {
  let cfg = {};
  if (current !== null && current.trim()) {
    try {
      cfg = JSON.parse(current);
    } catch (e) {
      return { status: "refused", detail: `not valid JSON (${e.message}); fix or move it, nothing was written` };
    }
    if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) return { status: "refused", detail: "not a JSON object; nothing was written" };
  }
  const existing = cfg[t.key];
  if (existing !== undefined && (typeof existing !== "object" || existing === null || Array.isArray(existing)))
    return { status: "refused", detail: `"${t.key}" is not an object; nothing was written` };
  const servers = { ...(existing ?? {}) };
  const others = Object.keys(servers).filter((k) => !SERVERS.includes(k));
  const steps = [];
  for (const [name, ours] of Object.entries(t.entries)) {
    const had = servers[name];
    // keep the person's own env on an existing entry; ours never has one
    const keptEnv = had && typeof had === "object" && had.env && typeof had.env === "object" ? had.env : undefined;
    const entry = keptEnv ? { ...ours, env: keptEnv } : ours;
    if (uninstall) {
      if (had === undefined) continue;
      delete servers[name];
      steps.push({ op: "remove", name });
    } else if (had === undefined) {
      servers[name] = entry;
      steps.push({ op: "add", name });
    } else if (!same(had, entry)) {
      servers[name] = entry;
      steps.push({ op: "update", name, was: had, now: entry }); // the dry run shows both, so a custom env is never lost unseen
    }
  }
  if (!steps.length) return uninstall ? { status: "absent", detail: "not installed" } : { status: "same", detail: "already installed, nothing to do" };
  const byOp = (op) => steps.filter((s) => s.op === op).map((s) => s.name);
  const parts = ["add", "update", "remove"].filter((op) => byOp(op).length).map((op) => `${op} ${t.key}.${byOp(op).join(", ")}`);
  if (others.length) parts.push(`keep ${others.join(", ")}`);
  const topLevel = Object.keys(cfg).filter((k) => k !== t.key);
  if (topLevel.length) parts.push(`keep settings ${topLevel.join(", ")}`);
  return { status: "change", detail: parts.join("; "), steps, next: JSON.stringify({ ...cfg, [t.key]: servers }, null, 2) + "\n" };
}

/** Back up (never over an older backup), then write a temporary file and rename it into place. */
export function apply(t, next, stamp) {
  mkdirSync(dirname(t.file), { recursive: true });
  let backup = null;
  if (existsSync(t.file)) {
    backup = `${t.file}.bak-${stamp}`;
    for (let i = 2; existsSync(backup); i++) backup = `${t.file}.bak-${stamp}-${i}`;
    copyFileSync(t.file, backup);
  }
  const tmp = `${t.file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, next);
  renameSync(tmp, t.file);
  return backup;
}

/** Start one entry exactly as written, with a client's minimal environment, and list its tools. */
export async function checkEntry(entry, timeoutMs = 20_000) {
  const require = createRequire(join(REPO, "servers", "log-mcp", "package.json")); // the SDK, from a server's node_modules
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport, getDefaultEnvironment } = require("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "install-check", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: entry.command, args: entry.args, env: { ...getDefaultEnvironment(), ...(entry.env ?? {}) }, stderr: "ignore" });
  let timer;
  try {
    const run = (async () => { await client.connect(transport); return (await client.listTools()).tools.map((x) => x.name); })();
    return await Promise.race([run, new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no answer within ${timeoutMs / 1000}s`)), timeoutMs); })]);
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => {});
  }
}

function parseArgs(argv) {
  const o = { home: homedir(), project: process.cwd(), clients: [], write: false, check: false, uninstall: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--home") o.home = resolve(argv[++i] ?? "");
    else if (a === "--project") o.project = resolve(argv[++i] ?? "");
    else if (a === "--client") o.clients.push(...(argv[++i] ?? "").split(","));
    else if (a === "--write") o.write = true;
    else if (a === "--check") o.check = true;
    else if (a === "--uninstall") o.uninstall = true;
    else throw new Error(`unknown option ${a}`);
  }
  const bad = o.clients.filter((c) => !CLIENTS.includes(c));
  if (bad.length) throw new Error(`unknown client ${bad.join(", ")}: one of ${CLIENTS.join(", ")}`);
  return o;
}

export async function main(argv = process.argv.slice(2), log = console.log) {
  const o = parseArgs(argv);
  const short = (p) => (p.startsWith(o.home + "/") ? "~" + p.slice(o.home.length) : p);
  const list = targets(o.home, o.project).filter((t) => !o.clients.length || o.clients.includes(t.client));
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  let failed = 0;

  const what = o.uninstall ? "remove" : "install";
  log(`${o.write ? "installing" : "dry run (add --write to change files)"}: ${what} ${SERVERS.join(", ")}`);
  log(`  node: ${process.execPath}`);
  log(`  servers: ${REPO}/servers/<name>/dist/index.js${o.uninstall ? "" : `; ${ENV_FILE_SERVERS.join(" and ")} read their own servers/<name>/.env`}`);
  for (const t of list) {
    const current = existsSync(t.file) ? readFileSync(t.file, "utf8") : null;
    const p = plan(current, t, o.uninstall);
    log(`${t.client.padEnd(15)} ${short(t.file)}`);
    log(`${"".padEnd(15)} ${p.status === "change" ? "" : `${p.status}: `}${p.detail}`);
    for (const s of p.steps ?? []) if (s.op === "update") {
      if (s.now.env) log(`${"".padEnd(17)}${s.name} keeps its env: ${Object.keys(s.now.env).join(", ")}`);
      log(`${"".padEnd(17)}${s.name} was: ${JSON.stringify(s.was)}`);
      log(`${"".padEnd(17)}${s.name} now: ${JSON.stringify(s.now)}`);
    }
    if (p.status === "refused") { failed++; continue; }
    if (p.status === "change" && o.write) {
      const backup = apply(t, p.next, stamp);
      log(`${"".padEnd(15)} written${backup ? `, backup ${short(backup)}` : " (new file)"}`);
    }
  }

  if (o.check) {
    for (const t of list) {
      const raw = existsSync(t.file) ? readFileSync(t.file, "utf8") : null;
      let cfg;
      try { cfg = raw === null ? {} : JSON.parse(raw); } catch { log(`check ${t.client.padEnd(15)} skipped: the file is not valid JSON`); continue; }
      for (const name of SERVERS) {
        const e = cfg?.[t.key]?.[name];
        if (!e) { log(`check ${t.client.padEnd(15)} ${name.padEnd(10)} not installed`); continue; }
        try {
          const tools = await checkEntry(e);
          log(`check ${t.client.padEnd(15)} ${name.padEnd(10)} ok: ${tools.length} tools (${tools.join(", ")})`);
        } catch (err) {
          log(`check ${t.client.padEnd(15)} ${name.padEnd(10)} FAILED: ${err.message}`);
          failed++;
        }
      }
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (err) => { console.error(`error: ${err.message}`); process.exit(2); });
}
