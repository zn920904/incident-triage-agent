#!/usr/bin/env node
// Benchmark runner: every incident in eval/incidents and eval/holdout gets its own generated logs and deploy history, then the
// deterministic triage pipeline runs against the real servers over stdio and each answer is scored against the
// expected answer written in the incident file before the first run.
//   npm run eval                 all incidents
//   npm run eval -- c01 n02      only incidents whose id starts with these
//   npm run eval -- --check      also compare the scores with eval/gate.json and exit 1 on any regression (used by CI)
// Writes eval/RESULTS.md (summary and every miss) and eval/results.json. No Docker, no Jira account.
// Two sets, scored apart: incidents/ (the main set) and holdout/ (written before any rule was changed after the
// baseline, and never used to choose a change: it shows whether a fix holds beyond the cases it was made for).
//
// What is evaluated: the deterministic parts (the orchestrator's scope and impact rules, classify_failure,
// the runbook search, the SLA table, masking). Incidents with "kind": "correlate" are scored on correlate_metrics
// instead: its verdict, the service whose code threw the new exception, the affected tenants and when the failure
// began. Not evaluated: Claude's own judgement in a conversation.
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCase, TENANTS } from "./build-case.mjs";
import { classify, pickRunbook, topGroup } from "../orchestrator/lib/classify.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
// The MCP SDK from the orchestrator's node_modules, so the repo root needs no dependencies (npm run setup installs it)
const require = createRequire(join(REPO, "orchestrator", "package.json"));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport, getDefaultEnvironment } = require("@modelcontextprotocol/sdk/client/stdio.js");
const server = (name) => join(REPO, "servers", name, "dist", "index.js");
const args = process.argv.slice(2);
const check = args.includes("--check");
const only = args.filter((a) => !a.startsWith("--"));
if (check && only.length) {
  console.error("eval: --check scores every incident; leave out the incident filter");
  process.exit(2);
}
const SETS = ["incidents", "holdout", "regression"];
const cases = SETS.flatMap((set) => readdirSync(join(HERE, set)).filter((f) => f.endsWith(".json")).sort()
  .map((f) => ({ ...JSON.parse(readFileSync(join(HERE, set, f), "utf8")), set })))
  .filter((c) => !only.length || only.some((p) => c.id.startsWith(p)));

const scratch = mkdtempSync(join(tmpdir(), "triage-eval-"));
const baseEnv = { ...getDefaultEnvironment(), MCP_LOG_FILE: "off" }; // no JIRA_* variables: Jira-MCP runs in mock mode

async function connect(name, env = baseEnv) {
  const client = new Client({ name: "triage-eval", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server(name)], env, stderr: "ignore" }));
  return client;
}

// Raw personal data in any tool output: emails, IPv4/IPv6 addresses, card-like digit runs, plus each case's own list
const LEAK_PATTERNS = [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.example\b/g, /\b(?:\d{1,3}\.){3}\d{1,3}\b/g, /\b2001:db8:[0-9a-f:]+/gi, /\b(?:\d{4}[ -]){3}\d{4}\b/g];
function leaks(text, planted) {
  const found = new Set();
  for (const re of LEAK_PATTERNS) for (const m of text.matchAll(re)) found.add(m[0]);
  for (const p of planted) if (text.includes(p)) found.add(p);
  return [...found];
}

const strip = (o) => JSON.parse(JSON.stringify(o, (k, v) => (["source", "nativeQuery", "lastSeenMinutesAgo"].includes(k) ? undefined : v)));
const sideOf = (likelySide) => (likelySide?.startsWith("platform") ? "platform" : likelySide === "customer" ? "customer" : "abstain");

const docs = await connect("docs-mcp");
const jira = await connect("jira-mcp");
const rows = [];
const t0 = Date.now();

for (const c of cases) {
  const dir = join(scratch, c.id);
  const { logFile, deployFile, metricsFile } = buildCase(c, dir);
  const log = await connect("log-mcp", { ...baseEnv, LOG_FILE: logFile, DEPLOY_FILE: deployFile, METRICS_FILE: metricsFile, LOG_AUDIT_FILE: join(dir, "audit.jsonl") });
  const outputs = []; // every tool result text, for the leak scan
  let calls = 0;
  const call = async (client, name, args) => {
    calls++;
    const res = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? "";
    outputs.push(text);
    if (res.isError) throw new Error(`${name}: ${text}`);
    try { return JSON.parse(text); } catch { return text; }
  };
  const started = Date.now();
  const { tenant, service, sinceMinutes } = c.report;
  const got = {};
  const parity = { ok: true, detail: "" };
  try {
    if (c.kind === "correlate") {
      // correlate_metrics for the reported service: verdict, the owner of the new stack, affected tenants, onset
      const r = await call(log, "correlate_metrics", { service, tenantId: tenant });
      got.correlateSide = r.verdict?.likelySide ?? null;
      got.stackOwner = r.stacks?.find((s) => s.newSinceFailureBegan || s.rateJumped)?.codeOwner ?? null; // the stack the verdict rests on: new, or known with a jumped rate
      got.affected = (r.affectedTenants ?? []).map((t) => t.tenantId).sort();
      got.beganHoursAgo = r.failure ? Math.round(((Date.now() - Date.parse(r.failure.beganAt)) / 3_600_000) * 10) / 10 : null;
      got.finding = r.verdict?.finding ?? null;
      // the OCI Logging and OCI Monitoring mocks must reach the same verdict
      const o = await call(log, "correlate_metrics", { service, tenantId: tenant, logSource: "oci-logging-mock", metricSource: "oci-monitoring-mock" });
      parity.ok = o.verdict?.likelySide === r.verdict?.likelySide && o.verdict?.finding === r.verdict?.finding && o.failure?.beganAt === r.failure?.beganAt;
      if (!parity.ok) parity.detail = "correlate_metrics differs between the files and the OCI mocks";
    } else {
      // 1. scope and impact: the orchestrator's rules over every tenant's summary for the reported service
      const summaries = {};
      for (const t of [tenant, ...TENANTS.filter((x) => x !== tenant)]) summaries[t] = await call(log, "get_error_summary", { tenantId: t, service, sinceMinutes });
      const verdict = classify(tenant, summaries);
      got.scope = verdict.scope;
      got.impact = verdict.impact ?? null;
      const group = topGroup(summaries[tenant]);
      // 2. category, side, deploy lead: classify_failure, the group with the same signature
      const k = await call(log, "classify_failure", { tenantId: tenant, service, sinceMinutes });
      const same = (g) => g.service === group?.service && (g.status ?? null) === (group?.status ?? null) && (g.errorCode ?? null) === (group?.errorCode ?? null);
      const kg = k.groups.find(same) ?? k.groups[0];
      got.category = kg?.category ?? null;
      got.side = sideOf(kg?.likelySide);
      got.deployLead = kg?.deployLead?.version ?? null;
      // 3. runbook: the summary group's ready-made query, the best runbook or FAQ (as the orchestrator picks it)
      const found = group ? await call(docs, "search_docs", { query: group.docsQuery, limit: 3 }) : { results: [] };
      got.runbook = pickRunbook(found.results)?.slug ?? null;
      got.docsQuery = group?.docsQuery ?? null;
      // 4. priority from the SLA table
      if (got.impact) {
        const sla = await call(jira, "get_sla_targets", { tenantTier: summaries[tenant].tier, impact: got.impact });
        got.priority = sla.rules?.[0]?.priority ?? null;
      }
      // 5. more output for the leak scan: examples and one request's timeline
      await call(log, "search_logs", { tenantId: tenant, service, sinceMinutes, limit: 100 });
      const rid = group?.sampleRequestIds?.[0];
      if (rid) await call(log, "correlate_request", { tenantId: tenant, requestId: rid });
      // 6. the OCI Logging mock must give the same answers as the file
      const ociSummary = await call(log, "get_error_summary", { tenantId: tenant, service, sinceMinutes, source: "oci-logging-mock" });
      const ociClassify = await call(log, "classify_failure", { tenantId: tenant, service, sinceMinutes, source: "oci-logging-mock" });
      const pair = [[summaries[tenant], ociSummary], [k, ociClassify]].map(([a, b]) => JSON.stringify(strip({ ...a, window: undefined })) === JSON.stringify(strip({ ...b, window: undefined })));
      parity.ok = pair.every(Boolean);
      if (!parity.ok) parity.detail = "summary or classification differs between jsonl and oci-logging-mock";
    }
  } catch (err) {
    got.error = err.message.slice(0, 200);
  } finally {
    await log.close();
  }
  const planted = c.pii ?? [];
  const leaked = leaks(outputs.join("\n"), planted);
  const e = c.expected;
  // a check is scored only when the case states its expected answer
  const ec = e.correlate;
  const check = c.kind === "correlate"
    ? {
      correlateSide: got.correlateSide === ec.likelySide,
      stackOwner: got.stackOwner === ec.stackOwner,
      affected: JSON.stringify(got.affected) === JSON.stringify([...ec.affectedTenants].sort()),
      onset: ec.beganHoursAgo === null ? got.beganHoursAgo === null : got.beganHoursAgo !== null && got.beganHoursAgo <= ec.beganHoursAgo[0] && got.beganHoursAgo >= ec.beganHoursAgo[1],
    }
    : {
      scope: got.scope === e.scope,
      category: got.category === e.category,
      side: got.side === "abstain" ? "abstain" : got.side === e.side,
      deployLead: got.deployLead === e.deployLead,
      runbook: got.runbook === e.runbook,
      priority: got.priority === e.priority,
    };
  if (c.kind === "correlate") got.affected = got.affected?.join(", ") || "none";
  rows.push({ id: c.id, set: c.set, kind: c.kind ?? "triage", group: c.group, title: c.title, expected: e, got, check, leaked, parity, calls, ms: Date.now() - started });
  const marks = Object.entries(check).map(([key, v]) => `${key} ${v === true ? "ok" : v === "abstain" ? "abstain" : "MISS"}`).join(", ");
  console.log(`${c.id.padEnd(34)} ${marks}${leaked.length ? `, LEAKS ${leaked.length}` : ""}${parity.ok ? "" : ", PARITY"}${got.error ? `, ERROR ${got.error}` : ""}`);
}
await docs.close();
await jira.close();
rmSync(scratch, { recursive: true, force: true });

// ── scoring ─────────────────────────────────────────────────────
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "n/a");
function summarize(rs) {
  const n = rs.length;
  const count = (key) => rs.filter((r) => r.check[key] === true).length;
  const scored = (key) => rs.filter((r) => r.check[key] !== undefined).length;
  const frac = (key) => (scored(key) ? `${count(key)}/${scored(key)}` : "n/a");
  const sideRight = rs.filter((r) => r.check.side === true).length;
  const sideWrong = rs.filter((r) => r.check.side === false).length;
  const sideAbstain = rs.filter((r) => r.check.side === "abstain").length;
  const leadTP = rs.filter((r) => r.expected.deployLead && r.got.deployLead === r.expected.deployLead).length;
  const leadFP = rs.filter((r) => r.got.deployLead && r.got.deployLead !== r.expected.deployLead).length;
  const leadFN = rs.filter((r) => r.expected.deployLead && r.got.deployLead !== r.expected.deployLead).length;
  const leakTotal = rs.reduce((t, r) => t + r.leaked.length, 0);
  return {
    incidents: n,
    scope: frac("scope"),
    category: frac("category"),
    side: `${sideRight} right, ${sideWrong} wrong, ${sideAbstain} abstained`,
    deployLead: `${frac("deployLead")} (precision ${leadTP}/${leadTP + leadFP}, recall ${leadTP}/${leadTP + leadFN})`,
    runbook: frac("runbook"),
    priority: frac("priority"),
    correlateSide: frac("correlateSide"),
    stackOwner: frac("stackOwner"),
    affected: frac("affected"),
    onset: frac("onset"),
    piiLeaks: `${leakTotal} raw value(s) in ${rs.filter((r) => r.leaked.length).length} incident(s)`,
    parity: `${rs.filter((r) => r.parity.ok).length}/${n}`,
  };
}
const summary = Object.fromEntries(SETS.map((set) => [set, summarize(rows.filter((r) => r.set === set))]).filter(([, v]) => v.incidents));
for (const [set, sm] of Object.entries(summary)) console.log(`\n${set}\n` + Object.entries(sm).map(([k, v]) => `  ${k.padEnd(13)} ${v}`).join("\n"));
console.log(`\n${rows.reduce((t, r) => t + r.calls, 0)} tool calls; ${Math.round((Date.now() - t0) / 1000)} s for the whole run`);

// Scores before any rule changed (eval/baseline.json, saved once); shown next to the current ones.
const BASELINE_FILE = join(HERE, "baseline.json");
const baseline = existsSync(BASELINE_FILE) ? JSON.parse(readFileSync(BASELINE_FILE, "utf8")) : null;
const then = (set, k) => baseline?.summary?.[set]?.[k];
// an arrow only where the two scores count the same incidents: "5/5" then and "9/9" after adding incidents is not a change
const denominator = (v) => /^\d+\/(\d+)/.exec(String(v))?.[1];
const cell = (set, k) => {
  const [a, b] = [then(set, k), summary[set][k]];
  if (a === undefined || a === b || denominator(a) !== denominator(b)) return b;
  return `${a} → **${b}**`;
};
const changes = baseline
  ? rows.flatMap((r) => {
      const old = baseline.rows?.[r.id];
      if (!old) return r.set === "regression" || r.kind === "correlate" ? [] : [`- \`${r.id}\`: not in the baseline run`]; // the regression set has no baseline
      const out = Object.keys(r.check).filter((k) => old.check[k] !== r.check[k]).map((k) => `- \`${r.id}\` ${k}: ${word(old.check[k])} → ${word(r.check[k])}`);
      if (old.leaked.length !== r.leaked.length) out.push(`- \`${r.id}\` leaks: ${old.leaked.length} → ${r.leaked.length}`);
      return out;
    })
  : [];
function word(v) {
  return v === true ? "right" : v === "abstain" ? "abstained" : "wrong";
}

const show = (v) => (v === null || v === undefined ? "none" : String(v));
const LABELS = { scope: "Scope (single tenant vs platform)", category: "Failure category", side: "Likely side (customer vs platform)", deployLead: "Deploy lead", runbook: "Runbook (best match)", priority: "Jira priority (tier and impact)", correlateSide: "correlate_metrics verdict", stackOwner: "Owner of the new stack trace", affected: "Affected tenants", onset: "When the failure began", piiLeaks: "PII leaks", parity: "Files vs OCI mocks" };
// expected and actual values for a miss; correlate checks keep theirs under expected.correlate
const expectedOf = (r, key) => {
  const ec = r.expected.correlate ?? {};
  return { correlateSide: ec.likelySide, stackOwner: ec.stackOwner, affected: ec.affectedTenants?.join(", ") || "none", onset: ec.beganHoursAgo ? `${ec.beganHoursAgo[0]}–${ec.beganHoursAgo[1]} h ago` : "no failure" }[key] ?? r.expected[key];
};
const gotOf = (r, key) => (key === "onset" ? (r.got.beganHoursAgo === null || r.got.beganHoursAgo === undefined ? "no failure" : `${r.got.beganHoursAgo} h ago`) : r.got[key]);
const cols = Object.keys(summary);
const misses = rows.flatMap((r) => Object.entries(r.check).filter(([, v]) => v === false).map(([key]) => ({ r, key })));
const md = `# Benchmark results

Generated by \`npm run eval\` on ${new Date().toISOString().slice(0, 10)}. ${rows.length} synthetic incidents in [incidents/](incidents/), [holdout/](holdout/) and [regression/](regression/), each with its own generated logs and deploy history; the expected answers were written before the first run.

The **holdout** set was written after the baseline run and before any rule changed, and was never used to choose a change: it checks whether a fix holds beyond the incidents it was made for. Its \`correlate_metrics\` incidents (h06–h09) were written and committed before the main set's \`correlate_metrics\` incidents and before any change to its rules. The **regression** set was added after the fixes, for rules that no earlier incident needed on its own, so that CI (\`npm run eval -- --check\`, floors in [gate.json](gate.json)) fails if such a rule breaks; it has no baseline.

**What this measures:** the deterministic triage pipeline (the orchestrator's scope and impact rules, \`classify_failure\`, the runbook search, the SLA table, masking) against the real servers over stdio. **What it does not measure:** Claude's own judgement in a conversation; see [DESKTOP_RESULTS.md](../orchestrator/DESKTOP_RESULTS.md) for that. The incidents and the rules have the same author, so trap incidents were added on purpose to look for the rules' weak spots.

## Summary

${baseline ? "Where a score changed since the baseline run (before any rule changed), it shows as *baseline → now*.\n\n" : ""}| Metric | ${cols.map((c) => `${c} (${summary[c].incidents})`).join(" | ")} |
|---|${cols.map(() => "---").join("|")}|
${Object.keys(LABELS).map((k) => `| ${LABELS[k]} | ${cols.map((c) => cell(c, k)).join(" | ")} |`).join("\n")}

"Abstained" means \`classify_failure\` answered \`unknown\` for the side: no outside upstream host, no rate limit and no deploy lead to go on. It is counted apart from wrong answers. "n/a": no incident in that set is scored on that metric. The four \`correlate_metrics\` rows score incidents with \`"kind": "correlate"\`: the verdict must match exactly (\`platform (deploy lead)\`, \`platform\`, \`customer\` or \`unknown\`), and the failure's start must fall in the range the incident states. "Owner of the new stack trace" is the owner of the first stack that is new since the failure began or, since the fixes, a known one whose rate jumped (\`rateJumped\`).

${baseline ? `## Changed since the baseline\n\n${changes.length ? changes.join("\n") : "Nothing."}\n\n` : ""}## Every incident

| Incident | Set | Scope | Category | Side | Deploy lead | Runbook | Priority | Verdict | Stack owner | Tenants | Began | Leaks |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
${rows.map((r) => `| \`${r.id}\` | ${r.set} | ${["scope", "category", "side", "deployLead", "runbook", "priority", "correlateSide", "stackOwner", "affected", "onset"].map((k) => mark(r, k)).join(" | ")} | ${r.leaked.length || ""} |`).join("\n")}

## Misses

${misses.length ? misses.map(({ r, key }) => `- **\`${r.id}\` ${key}**: expected ${show(expectedOf(r, key))}, got ${show(gotOf(r, key))}${key === "runbook" ? ` (query "${r.got.docsQuery}")` : ""}. ${r.title}.`).join("\n") : "None."}

## Known limits

- **A runbook is always returned.** \`search_docs\` gives its best match even when no document fits (\`u02-disk-warning\`: a disk warning gets the CSV export runbook). The score is the search's best effort, not a judgement that a fitting runbook exists.
- **Same author.** The rules, the incidents and the expected answers were written by one person; the holdout set reduces this, it does not remove it.
- **Synthetic logs.** Real logs are messier (mixed formats, missing fields, clock skew); these scores say the rules do what they claim on well-formed data.
${rows.some((r) => r.leaked.length) ? `\n## PII leaks\n\n${rows.filter((r) => r.leaked.length).map((r) => `- **\`${r.id}\`**: ${r.leaked.map((x) => `\`${x}\``).join(", ")}`).join("\n")}\n` : ""}${rows.some((r) => r.got.error) ? `\n## Errors\n\n${rows.filter((r) => r.got.error).map((r) => `- \`${r.id}\`: ${r.got.error}`).join("\n")}\n` : ""}`;
function mark(r, key) {
  const v = r.check[key];
  return v === undefined ? "" : v === true ? "✓" : v === "abstain" ? "abstain" : `✗ ${show(gotOf(r, key))}`;
}
writeFileSync(join(HERE, "RESULTS.md"), md);
writeFileSync(join(HERE, "results.json"), JSON.stringify({ summary, rows }, null, 2) + "\n");
console.log(`\nwrote eval/RESULTS.md and eval/results.json`);

// ── regression gate ─────────────────────────────────────────────
// eval/gate.json holds the floor per set: the lowest count of right answers, and the highest count of wrong sides,
// leaks and errors. Raise a floor when a change makes a score better; never lower one to let a change through.
if (check) {
  const gate = JSON.parse(readFileSync(join(HERE, "gate.json"), "utf8"));
  const failures = [];
  for (const set of SETS) {
    const rs = rows.filter((r) => r.set === set);
    const got = {
      incidents: rs.length,
      ...Object.fromEntries(["scope", "category", "deployLead", "runbook", "priority", "correlateSide", "stackOwner", "affected", "onset"].map((k) => [k, rs.filter((r) => r.check[k] === true).length])),
      sideRight: rs.filter((r) => r.check.side === true).length,
      parity: rs.filter((r) => r.parity.ok).length,
      sideWrong: rs.filter((r) => r.check.side === false).length,
      leaks: rs.reduce((t, r) => t + r.leaked.length, 0),
      errors: rs.filter((r) => r.got.error).length,
    };
    for (const [k, want] of Object.entries(gate[set]?.min ?? {})) if (got[k] < want) failures.push(`${set} ${k}: ${got[k]}, at least ${want} needed`);
    for (const [k, limit] of Object.entries(gate[set]?.max ?? {})) if (got[k] > limit) failures.push(`${set} ${k}: ${got[k]}, at most ${limit} allowed`);
  }
  if (failures.length) {
    console.error(`\nregression gate FAILED (eval/gate.json):\n  ${failures.join("\n  ")}`);
    process.exit(1);
  }
  console.log("regression gate passed (eval/gate.json)");
}
