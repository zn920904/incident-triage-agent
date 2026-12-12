// Scripted MCP host for the incident triage workflow.
// It starts the four servers as stdio child processes, as Claude Desktop does, and runs the
// triage steps in a fixed order so each server's output feeds the next call:
//   Log-MCP (scope, compare tenants) -> Docs-MCP (runbook) -> Jira-MCP (existing bug or new bug)
//   -> Email-MCP (contact, draft). The draft is then discarded: this script never sends email.
//
// Usage:
//   node triage.mjs --tenant tenant-a --service webhooks
//   node triage.mjs --tenant tenant-b --service payments-api
//   node triage.mjs --tenant tenant-a --service webhooks --without jira-mcp
//   node triage.mjs --http ...   (connect to the four servers already running over Streamable HTTP)
//   node triage.mjs ... --log-source elk   (Log-MCP reads Elasticsearch, with servers/log-mcp/.env; or oci for the OCI Logging mock)
//
// Safety: in stdio mode Jira runs in mock mode (no JIRA_* variables are passed), and audit logs and the
// outbox go to a temporary folder, so a demo run never touches real Jira or the project's data files.
// In --http mode the servers were started separately, with their own settings: the run still stops
// unless Jira reports mock mode, and audit lines go wherever those servers write them.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { classify, customerSummary, jiraQuery, pickRunbook } from "./lib/classify.mjs";
import { logMcpEnv } from "./lib/log-source.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), ".."); // resolved from this file, not from cwd
// Keys match the server names in claude_desktop_config.json
const SERVERS = {
  "log-mcp": join(REPO, "servers", "log-mcp", "dist", "index.js"),
  "docs-mcp": join(REPO, "servers", "docs-mcp", "dist", "index.js"),
  "jira-mcp": join(REPO, "servers", "jira-mcp", "dist", "index.js"),
  "email-mcp": join(REPO, "servers", "email-mcp", "dist", "index.js"),
};
// HTTP mode: default ports of each server's start:http; override with LOG_MCP_URL etc.
// Each server has its own key, read from LOG_MCP_API_KEY, DOCS_MCP_API_KEY, JIRA_MCP_API_KEY, EMAIL_MCP_API_KEY.
const HTTP_PORTS = { "log-mcp": 3201, "docs-mcp": 3202, "jira-mcp": 3203, "email-mcp": 3204 };
const envName = (name, suffix) => `${name.toUpperCase().replace(/-/g, "_")}_${suffix}`; // "log-mcp" -> LOG_MCP_URL

const { values: opts } = parseArgs({
  options: {
    tenant: { type: "string", default: "tenant-a" },
    service: { type: "string", default: "webhooks" },
    since: { type: "string", default: "1440" }, // minutes to look back
    without: { type: "string", multiple: true, default: [] }, // simulate a missing server
    http: { type: "boolean", default: false }, // connect over Streamable HTTP instead of starting child processes
    "log-source": { type: "string", default: "jsonl" }, // jsonl, elk or oci: where Log-MCP reads logs (stdio mode)
    "log-env": { type: "string", default: join(REPO, "servers", "log-mcp", ".env") }, // Elasticsearch settings for --log-source elk
  },
});
const sinceMinutes = Number(opts.since);

// ── 1. Connect: one client per server, started from a temp folder to prove paths do not depend on cwd ──
const scratch = mkdtempSync(join(tmpdir(), "triage-")); // audit logs and outbox for this run only
const env = {
  ...getDefaultEnvironment(), // PATH, HOME, ... (the SDK passes only these by default)
  LOG_AUDIT_FILE: join(scratch, "log-access-audit.jsonl"),
  EMAIL_AUDIT_FILE: join(scratch, "email-audit.jsonl"),
  OUTBOX_FILE: join(scratch, "sent-emails.jsonl"),
};
// Log-MCP alone may get another log source; the other servers keep the environment above
let logEnv = env;
if (opts.http && opts["log-source"] !== "jsonl") {
  console.log(`--log-source is ignored with --http: the servers were started with their own settings`);
} else {
  try { logEnv = logMcpEnv(opts["log-source"], env, opts["log-env"]); } catch (err) { console.log(`✘ ${err.message}`); process.exit(1); }
}
const clients = {};
const transports = {}; // kept so HTTP sessions can be ended with DELETE at the end
for (const [name, entry] of Object.entries(SERVERS)) {
  if (opts.without.includes(name)) { console.log(`- ${name} left out (--without)`); continue; }
  const client = new Client({ name: "triage-orchestrator", version: "1.0.0" });
  try {
    let transport, via;
    if (opts.http) {
      const url = process.env[envName(name, "URL")] ?? `http://127.0.0.1:${HTTP_PORTS[name]}/mcp`;
      const key = process.env[envName(name, "API_KEY")];
      transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: key ? { "x-api-key": key } : {} } });
      via = `HTTP ${url}`;
    } else {
      transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: scratch, env: name === "log-mcp" ? logEnv : env, stderr: "pipe" });
      via = name === "log-mcp" && !opts.http && opts["log-source"] !== "jsonl" ? `stdio, log source ${opts["log-source"]}` : "stdio";
    }
    const t0 = performance.now();
    await client.connect(transport);
    clients[name] = client;
    transports[name] = transport;
    console.log(`✔ connected ${name} via ${via} (${Math.round(performance.now() - t0)} ms)`);
  } catch (err) {
    console.log(`✘ ${name} failed to ${opts.http ? "connect" : "start"}: ${err.message}`); // one failure does not stop the others
  }
}

// ── 2. Merged tool palette: tool names must be unique across all servers the host loads ──
const owners = new Map(); // tool name -> servers that expose it
let listed = 0, templates = 0; // resources: concrete URIs and URI templates
for (const [name, client] of Object.entries(clients)) {
  for (const t of (await client.listTools()).tools) owners.set(t.name, [...(owners.get(t.name) ?? []), name]);
  const caps = client.getServerCapabilities();
  if (caps?.resources) {
    listed += (await client.listResources()).resources.length;
    templates += (await client.listResourceTemplates()).resourceTemplates.length;
  }
}
const dupes = [...owners].filter(([, s]) => s.length > 1);
console.log(`\n${owners.size} tools, ${listed} listed resources, ${templates} resource templates across ${Object.keys(clients).length} servers; duplicate tool names: ${dupes.length ? dupes.map(([t, s]) => `${t} (${s.join(", ")})`).join("; ") : "none"}`);
if (dupes.length) { console.log("Stopping: rename the duplicated tools or disable one server first."); await closeAll(); process.exit(1); }

// ── 3. Call helper: prints a one-line tool call log (server / tool / input -> result) ──
let step = 0;
async function call(server, tool, args) {
  step++;
  console.log(`\n[${step}] ${server} / ${tool}  ${JSON.stringify(args)}`);
  if (!clients[server]) { console.log("    -> server not connected, step skipped"); return null; }
  const res = await clients[server].callTool({ name: tool, arguments: args });
  const text = res.content?.[0]?.text ?? "";
  console.log(`    -> ${res.isError ? "ERROR: " : ""}${text.replace(/\s+/g, " ").slice(0, 260)}`);
  if (res.isError) return null;
  try { return JSON.parse(text); } catch { return text; }
}
// Jira writes take two calls: the first returns a preview and a confirm token and writes nothing.
// This script runs against mock Jira only (checked below), so it confirms its own preview; a person-facing
// client must show the preview to the person first.
async function previewThenWrite(server, tool, args) {
  const preview = await call(server, tool, args);
  const token = typeof preview === "string" ? preview.match(/confirm: "([^"]+)"/)?.[1] : undefined;
  if (!token) return preview;
  console.log("    (scripted demo on mock Jira: confirming its own preview)");
  return call(server, tool, { ...args, confirm: token });
}
async function closeAll() {
  for (const [name, c] of Object.entries(clients)) {
    if (transports[name] instanceof StreamableHTTPClientTransport) await transports[name].terminateSession().catch(() => {}); // DELETE /mcp: close() alone leaves the server session open
    await c.close();
  }
}

// ── 4. Triage workflow ──
const { tenant: tenantId, service } = opts;
console.log(`\n=== Triage: ${tenantId} reports problems with ${service} (last ${sinceMinutes} min) ===`);

// 4a. Scope: the reporting tenant's errors for this service
const summaries = {};
summaries[tenantId] = await call("log-mcp", "get_error_summary", { tenantId, service, sinceMinutes });
if (!summaries[tenantId]) { console.log("\nLog-MCP is required to triage. Stopping."); await closeAll(); process.exit(1); }

// 4b. Compare: same service for every other tenant listed in logs://sources (the host may read resources)
const sources = JSON.parse((await clients["log-mcp"].readResource({ uri: "logs://sources" })).contents[0].text);
for (const t of sources.tenants.map((x) => x.id).filter((id) => id !== tenantId)) {
  summaries[t] = await call("log-mcp", "get_error_summary", { tenantId: t, service, sinceMinutes });
}

// 4c. Classify (deterministic rules in lib/classify.mjs)
const c = classify(tenantId, summaries);
console.log(`\nClassification: ${JSON.stringify({ scope: c.scope, tier: c.tier, signature: c.signature, affectedTenants: c.affectedTenants, failureRate: c.failureRate, impact: c.impact, lastSeenMinutesAgo: summaries[tenantId].groups.find((g) => g.lastSeen === c.lastSeen)?.lastSeenMinutesAgo })}`);
console.log(`  ${c.reason}`);
if (c.scope === "none") { await closeAll(); process.exit(0); }

// 4d. Runbook: the summary's ready-made docsQuery, then the full text of the best match
const docs = await call("docs-mcp", "search_docs", { query: c.docsQuery, limit: 3 });
const runbook = pickRunbook(docs?.results);
if (runbook) await call("docs-mcp", "get_doc", { slug: runbook.slug });

// 4e. Jira: comment on an unresolved bug for the same failure, otherwise file one with SLA priority
const query = jiraQuery(c.signature);
const found = await call("jira-mcp", "search_issues", { text: query, unresolvedOnly: true, maxResults: 5 });
if (found && found.mode !== "mock") { console.log("Refusing to continue: Jira is not in mock mode."); await closeAll(); process.exit(1); }
const evidence =
  `Triage evidence (${new Date().toISOString()}): ${c.failingRecords} of ${c.totalRecords} ${service} records failed (${c.failureRate}%) ` +
  `for ${tenantId} between ${c.firstSeen} and ${c.lastSeen}. Same signature seen for: ${c.affectedTenants.join(", ")}. ` +
  `Runbook: ${runbook ? runbook.slug : "none found"}.`;
let jiraKey = found?.issues?.[0]?.key;
if (jiraKey) {
  await previewThenWrite("jira-mcp", "add_comment", { key: jiraKey, body: evidence });
} else if (clients["jira-mcp"]) {
  await call("jira-mcp", "get_sla_targets", { tenantTier: c.tier, impact: c.impact });
  const created = await previewThenWrite("jira-mcp", "create_bug", {
    summary: `${service} ${c.signature.status ?? c.signature.errorCode ?? "errors"} for ${c.scope === "platform" ? "multiple tenants" : tenantId}`,
    description: `${evidence}\n\nClassification: ${c.scope}. ${c.reason}`,
    environment: `prod / ${c.affectedTenants.join(", ")}`,
    tenantTier: c.tier,
    impact: c.impact,
    labels: [c.scope === "platform" ? "platform" : tenantId, service],
  });
  jiraKey = created?.created?.key;
}

// 4f. Email: contact from the directory, acknowledgement draft, then discard (a human must approve any send)
if (!jiraKey) {
  console.log("\nNo Jira key (Jira-MCP missing or failed): every email template needs one, so no draft is made.");
} else {
  const contacts = await call("email-mcp", "list_contacts", { tenantId });
  const contact = contacts?.contacts?.find((x) => /on-call|platform|support/i.test(x.role)) ?? contacts?.contacts?.[0];
  if (contact) {
    const draft = await call("email-mcp", "draft_email", {
      tenantId,
      to: contact.email,
      templateId: "incident-acknowledged",
      variables: { jiraKey, summary: customerSummary(c), impact: c.impact },
    });
    if (draft?.draftId) {
      console.log(`\n--- Draft for human review ---\nTo: ${draft.to}\nSubject: ${draft.subject}\n\n${draft.body}\n------------------------------`);
      await call("email-mcp", "discard_draft", { draftId: draft.draftId }); // the script never approves its own draft
    }
  }
}

console.log(`\nDone in ${step} tool calls. Jira key: ${jiraKey ?? "none"}. Nothing was sent. ${opts.http ? "Over HTTP: audit lines are in each server's own data folder." : `Scratch files: ${scratch}`}`);
await closeAll();
