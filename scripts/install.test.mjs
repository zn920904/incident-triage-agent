// Installer tests: only our entries change, a file that is not valid JSON is never written, backups are never
// replaced, entries use absolute paths and no secrets, and --check starts each entry as written.
// Run from the repo root with: npm test (the servers must be built for the --check tests).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { REPO, SERVERS, apply, entries, main, plan, targets } from "./install.mjs";

const fresh = () => mkdtempSync(join(tmpdir(), "install-"));
const T = (client, home = "/h", project = "/p") => targets(home, project, "darwin").find((t) => t.client === client);
const quiet = () => { const lines = []; return { log: (l) => lines.push(l), lines }; };

test("entries use absolute paths and carry no secrets", () => {
  const e = entries();
  assert.deepEqual(Object.keys(e), SERVERS);
  for (const [name, v] of Object.entries(e)) {
    assert.ok(isAbsolute(v.command) && v.command === process.execPath, name);
    assert.ok(v.args.every((a) => isAbsolute(a.replace(/^--env-file-if-exists=/, ""))), name);
    assert.equal(v.env, undefined, name); // nothing secret in a file that gets copied and pasted around
  }
  for (const s of ["log-mcp", "jira-mcp"]) assert.equal(e[s].args[0], `--env-file-if-exists=${join(REPO, "servers", s, ".env")}`);
  assert.deepEqual(e["docs-mcp"].args, [join(REPO, "servers", "docs-mcp", "dist", "index.js")]);
});

test("each client has its own file and key; Claude Code and VS Code entries say stdio", () => {
  const t = targets("/h", "/p", "darwin");
  assert.deepEqual(t.map((x) => [x.client, x.file, x.key]), [
    ["claude-desktop", "/h/Library/Application Support/Claude/claude_desktop_config.json", "mcpServers"],
    ["claude-code", "/p/.mcp.json", "mcpServers"],
    ["cursor", "/h/.cursor/mcp.json", "mcpServers"],
    ["vscode", "/p/.vscode/mcp.json", "servers"],
  ]);
  assert.equal(targets("/h", "/p", "linux")[0].file, "/h/.config/Claude/claude_desktop_config.json");
  assert.equal(targets("/h", "/p", "win32")[0].file, "/h/AppData/Roaming/Claude/claude_desktop_config.json");
  assert.equal(T("vscode").entries["log-mcp"].type, "stdio");
  // what is actually written: every entry of every client uses this Node's absolute path, never a bare "node"
  for (const x of targets("/h", "/p")) for (const v of Object.values(x.entries)) assert.equal(v.command, process.execPath, x.client);
  assert.equal(T("cursor").entries["log-mcp"].type, undefined);
});

test("other servers and settings are kept", () => {
  const current = JSON.stringify({ mcpServers: { filesystem: { command: "npx" }, github: { command: "gh-mcp" } }, globalShortcut: "Alt+Space" });
  const p = plan(current, T("claude-desktop"));
  assert.equal(p.status, "change");
  assert.equal(p.detail, "add mcpServers.log-mcp, docs-mcp, jira-mcp, email-mcp; keep filesystem, github; keep settings globalShortcut");
  const next = JSON.parse(p.next);
  assert.deepEqual(next.mcpServers.filesystem, { command: "npx" });
  assert.deepEqual(next.mcpServers.github, { command: "gh-mcp" });
  assert.equal(next.globalShortcut, "Alt+Space");
  assert.deepEqual(Object.keys(next.mcpServers), ["filesystem", "github", ...SERVERS]);
});

test("installing twice changes nothing", () => {
  const once = plan(null, T("claude-code")).next;
  assert.deepEqual(plan(once, T("claude-code")), { status: "same", detail: "already installed, nothing to do" });
});

test("a changed entry is an update that keeps the person's env, and the dry run shows what it was", () => {
  const env = { DOCS_DIR: "/kb", DOCS_BASE_URL: "https://example.com/kb" };
  const current = JSON.stringify({ mcpServers: { "docs-mcp": { command: "node", args: ["/old/index.js"], env } } });
  const p = plan(current, T("claude-desktop"));
  const update = p.steps.find((s) => s.op === "update");
  assert.equal(update.name, "docs-mcp");
  assert.equal(update.was.command, "node");
  assert.equal(update.now.command, process.execPath); // the command and args are ours
  assert.deepEqual(update.now.env, env); // the env is theirs, kept as it was
  assert.deepEqual(JSON.parse(p.next).mcpServers["docs-mcp"].env, env);
  assert.match(p.detail, /update mcpServers\.docs-mcp/);
  // once updated, a second run is "same": the kept env does not count as a difference
  assert.deepEqual(plan(p.next, T("claude-desktop")), { status: "same", detail: "already installed, nothing to do" });
});

test("a file that is not valid JSON is never overwritten", async () => {
  assert.match(plan('{ "mcpServers": { "github": { "command": "gh-mcp" }, }', T("cursor")).detail, /^not valid JSON \(.*position 53.*\); fix or move it, nothing was written$/);
  assert.equal(plan("[1, 2]", T("cursor")).status, "refused"); // valid JSON, but not an object
  assert.equal(plan('{ "mcpServers": [] }', T("cursor")).status, "refused"); // the key holds the wrong type
  // through the real command: --write leaves the file byte for byte, and the exit code is 1
  const home = fresh();
  mkdirSync(join(home, ".cursor"));
  const broken = '{ "mcpServers": { "github": { "command": "gh-mcp" }, }';
  writeFileSync(join(home, ".cursor", "mcp.json"), broken);
  const out = quiet();
  assert.equal(await main(["--home", home, "--project", fresh(), "--client", "cursor", "--write"], out.log), 1);
  assert.equal(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"), broken);
  assert.deepEqual(readdirSync(join(home, ".cursor")), ["mcp.json"]); // no backup, no temp file
});

test("uninstall removes only our entries; VS Code uses the servers key", () => {
  const current = JSON.stringify({ servers: { playwright: { type: "stdio", command: "npx" } } });
  const installed = plan(current, T("vscode")).next;
  assert.deepEqual(Object.keys(JSON.parse(installed).servers), ["playwright", ...SERVERS]);
  const removed = plan(installed, T("vscode"), true);
  assert.equal(removed.detail, "remove servers.log-mcp, docs-mcp, jira-mcp, email-mcp; keep playwright");
  assert.deepEqual(JSON.parse(removed.next), { servers: { playwright: { type: "stdio", command: "npx" } } });
  assert.deepEqual(plan(removed.next, T("vscode"), true), { status: "absent", detail: "not installed" });
});

test("backups are never replaced, a new file gets none, and no temp file is left", () => {
  const dir = fresh();
  const t = { file: join(dir, "sub", "config.json") };
  assert.equal(apply(t, "{}\n", "20261212T000000"), null); // new file: nothing to back up
  writeFileSync(t.file, '{"v":1}');
  assert.equal(apply(t, '{"v":2}', "20261212T000000"), `${t.file}.bak-20261212T000000`);
  assert.equal(apply(t, '{"v":3}', "20261212T000000"), `${t.file}.bak-20261212T000000-2`); // same second: a new name
  assert.equal(readFileSync(`${t.file}.bak-20261212T000000`, "utf8"), '{"v":1}'); // the oldest copy is intact
  assert.equal(readFileSync(t.file, "utf8"), '{"v":3}');
  assert.deepEqual(readdirSync(join(dir, "sub")).sort(), ["config.json", "config.json.bak-20261212T000000", "config.json.bak-20261212T000000-2"]);
});

test("--write --check installs into a throwaway home and starts every entry as written", { timeout: 120_000 }, async () => {
  const home = fresh(), project = fresh();
  const desktop = targets(home, project)[0].file;
  mkdirSync(join(desktop, ".."), { recursive: true });
  writeFileSync(desktop, JSON.stringify({ mcpServers: { filesystem: { command: "npx" } }, globalShortcut: "Alt+Space" }));
  const out = quiet();
  assert.equal(await main(["--home", home, "--project", project, "--client", "claude-desktop", "--write", "--check"], out.log), 0);
  const checks = out.lines.filter((l) => l.startsWith("check "));
  assert.equal(checks.length, 4);
  assert.ok(checks.every((l) => / ok: \d+ tools/.test(l)), checks.join("\n"));
  assert.match(checks.find((l) => l.includes("docs-mcp")), /ok: 6 tools/);
  const cfg = JSON.parse(readFileSync(desktop, "utf8"));
  assert.deepEqual(cfg.mcpServers.filesystem, { command: "npx" });
  assert.equal(cfg.globalShortcut, "Alt+Space");
  assert.ok(existsSync(join(desktop, "..")) && readdirSync(join(desktop, "..")).some((f) => f.includes(".bak-")));
});

test("--check reports an entry that cannot start, and the exit code says so", { timeout: 60_000 }, async () => {
  const home = fresh(), project = fresh();
  const file = join(project, ".mcp.json");
  writeFileSync(file, JSON.stringify({ mcpServers: { "log-mcp": { type: "stdio", command: process.execPath, args: ["/no/such/index.js"] } } }));
  const out = quiet();
  assert.equal(await main(["--home", home, "--project", project, "--client", "claude-code", "--check"], out.log), 1);
  assert.match(out.lines.find((l) => l.includes("log-mcp") && l.startsWith("check")), /FAILED/);
  assert.equal(readFileSync(file, "utf8").includes("/no/such/index.js"), true); // a dry run with --check writes nothing
});
