// Tests for email-mcp. Run with: npm test (builds first, then uses node:test against dist/).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { compose, findTemplate } from "../dist/templates.js";
import { formatDuration } from "../dist/sla.js";
import { Directory } from "../dist/directory.js";
import { Mailer, EmailError } from "../dist/mailer.js";
import { JsonlFile, Outbox } from "../dist/outbox.js";

const ROOT = resolve(import.meta.dirname, "..");
const DATA = resolve(ROOT, "..", "..", "data");
const TENANTS = join(DATA, "tenants.json");
const CONTACTS = join(DATA, "contacts.json");
const NOW = new Date("2026-12-10T18:00:00Z");

let dir;
before(() => (dir = mkdtempSync(join(tmpdir(), "email-mcp-"))));
after(() => rmSync(dir, { recursive: true, force: true }));

// A mailer with its own outbox/audit files and a clock the test can move
let n = 0;
function setup(start = NOW) {
  const clock = { t: start.getTime() };
  const name = `run${n++}`;
  const outbox = new Outbox(join(dir, `${name}-outbox.jsonl`));
  const auditPath = join(dir, `${name}-audit.jsonl`);
  const mailer = new Mailer(new Directory(TENANTS, CONTACTS), outbox, new JsonlFile(auditPath), () => new Date(clock.t));
  return { mailer, outbox, auditPath, clock, advance: (min) => (clock.t += min * 60_000) };
}

const ack = (over = {}) => ({
  tenantId: "tenant-a",
  to: "oncall@tenant-a.example",
  templateId: "incident-acknowledged",
  variables: { jiraKey: "INC-7", contactName: "Priya Shah", summary: "Webhook deliveries to your endpoint are failing with 502 errors since 09:10 UTC.", impact: "degraded", ...over },
});
const update = (over = {}) => ({
  tenantId: "tenant-b",
  to: "support@tenant-b.example",
  templateId: "incident-update",
  variables: { jiraKey: "INC-8", contactName: "Lena Fischer", status: "identified", update: "The search reindex stalled; we are restarting it.", nextUpdateHours: 4, ...over },
});
const rejects = (fn, re) => assert.throws(fn, (e) => e instanceof EmailError && re.test(e.message));

// ── templates and typed variables ──────────────────────────────
test("SLA promise is derived from tier x impact, and hours are pluralized correctly", () => {
  assert.equal(formatDuration(15), "15 minutes");
  assert.equal(formatDuration(60), "1 hour");
  assert.equal(formatDuration(1440), "24 hours");
  const t = findTemplate("incident-acknowledged");
  const ent = compose(t, ack({ impact: "outage" }).variables, { tier: "enterprise", now: NOW });
  assert.match(ent.body, /next update within 15 minutes\./);
  assert.match(ent.body, /Impact level: Outage/);
  const starter = compose(t, ack({ impact: "minor" }).variables, { tier: "starter", now: NOW });
  assert.match(starter.body, /within 24 hours\./);
  assert.equal(ent.subject, "[INC-7] We are investigating your reported issue");
  const one = compose(findTemplate("incident-update"), update({ nextUpdateHours: 1 }).variables, { tier: "professional", now: NOW });
  assert.match(one.body, /within 1 hour\./);
  assert.match(one.subject, /Update: Cause identified, fix in progress/);
});

test("typed variables reject free text where a number or a full date is expected", () => {
  const u = findTemplate("incident-update");
  assert.throws(() => compose(u, update({ nextUpdateHours: "4 hours" }).variables, { tier: "starter", now: NOW }), /whole number \(e\.g\. 4\)/);
  assert.throws(() => compose(u, update({ nextUpdateHours: 0 }).variables, { tier: "starter", now: NOW }), /between 1 and 72/);
  assert.equal(compose(u, update({ nextUpdateHours: "4" }).variables, { tier: "starter", now: NOW }).values.nextUpdateHours, 4);

  const r = findTemplate("incident-resolved");
  const base = { jiraKey: "inc-9", contactName: "Tom Okafor", rootCause: "A connection pool limit in the export service.", prevention: "Raised the limit and added an alert." };
  assert.throws(() => compose(r, { ...base, resolvedDate: "March 15" }, { tier: "starter", now: NOW }), /YYYY-MM-DD/);
  assert.throws(() => compose(r, { ...base, resolvedDate: "2026-02-30" }, { tier: "starter", now: NOW }), /YYYY-MM-DD/);
  assert.throws(() => compose(r, { ...base, resolvedDate: "2026-12-11" }, { tier: "starter", now: NOW }), /cannot be in the future/);
  const ok = compose(r, { ...base, resolvedDate: "2026-12-10" }, { tier: "starter", now: NOW });
  assert.match(ok.body, /resolved on December 10, 2026\./);
  assert.equal(ok.subject, "[INC-9] Resolved"); // key normalized to upper case
});

test("all problems are reported at once: missing, unknown, invalid enum and key", () => {
  const t = findTemplate("incident-acknowledged");
  assert.throws(
    () => compose(t, { jiraKey: "seven", contactName: "Priya Shah", impact: "huge", agnetName: "x" }, { tier: "enterprise", now: NOW }),
    (e) => /unknown variable\(s\): agnetName/.test(e.message) && /jiraKey must be a Jira key/.test(e.message) && /summary is required/.test(e.message) && /impact must be one of: outage, degraded, minor/.test(e.message)
  );
});

test("values containing PII or masked placeholders are rejected without echoing them", () => {
  const t = findTemplate("incident-acknowledged");
  const cases = [
    ["Failures for ops@acme-corp.example since 09:10.", /contains an email address/],
    ["Requests from 203.0.113.42 time out.", /contains an IP address/],
    ["Calls with Bearer abc.def-123 fail.", /contains a token/],
    ["Key sk_live_ABCDEFGH12 was rejected.", /contains an API key/],
    ["Requests from [IP] were rejected for [EMAIL].", /masked placeholder/],
  ];
  for (const [summary, re] of cases) {
    assert.throws(() => compose(t, ack({ summary }).variables, { tier: "enterprise", now: NOW }), (e) => {
      assert.match(e.message, re);
      assert.ok(!e.message.includes(summary.split(" ")[2]), "error message must not echo the value");
      return true;
    });
  }
  // single pass: a placeholder inside a value is printed, not substituted
  const out = compose(t, ack({ summary: "Literal {{jiraKey}} in text." }).variables, { tier: "enterprise", now: NOW });
  assert.match(out.body, /Literal \{\{jiraKey\}\} in text\./);
});

// ── recipients ─────────────────────────────────────────────────
test("recipient must be a contact of the same tenant (case-insensitive)", () => {
  const { mailer } = setup();
  rejects(() => mailer.createDraft({ ...ack(), to: "support@tenant-b.example" }), /not a listed contact of tenant-a/);
  rejects(() => mailer.createDraft({ ...ack(), to: "someone@gmail.example" }), /not a listed contact/);
  rejects(() => mailer.createDraft({ ...ack(), tenantId: "tenant-z" }), /Unknown tenant tenant-z/);
  const d = mailer.createDraft({ ...ack(), to: "OnCall@Tenant-A.example" });
  assert.equal(d.to, "oncall@tenant-a.example");
  assert.equal(d.tier, "enterprise");
  const w = mailer.createDraft(ack({ contactName: "Jordan Lee" }));
  assert.match(w.warnings[0], /differs from the listed name/);
});

// ── draft, send, expiry ────────────────────────────────────────
test("drafts are single use and expire after 10 minutes", () => {
  const { mailer, outbox, advance } = setup();
  const d = mailer.createDraft(ack());
  assert.match(d.draftId, /^DFT-[0-9A-F]{8}$/);
  const sent = mailer.send(d.draftId.toLowerCase());
  assert.match(sent.messageId, /^MSG-[0-9A-F]{8}$/);
  rejects(() => mailer.send(d.draftId), /not found or expired/);
  const late = mailer.createDraft(ack());
  advance(10);
  rejects(() => mailer.send(late.draftId), /not found or expired/);
  assert.equal(outbox.all().length, 1);
  assert.equal(outbox.all()[0].jiraKey, "INC-7");
});

test("a repeat of the same email is flagged as a duplicate", () => {
  const { mailer } = setup();
  mailer.send(mailer.createDraft(ack()).draftId);
  const again = mailer.createDraft(ack());
  assert.match(again.warnings.join(" "), /already sent to this recipient .*MSG-/);
  // a different status update for the same incident is not a duplicate
  mailer.send(mailer.createDraft(update()).draftId);
  assert.equal(mailer.createDraft(update({ status: "monitoring" })).warnings.length, 0);
});

// ── rate limits ────────────────────────────────────────────────
test("per-recipient limit (3/hour) is counted from the outbox and survives a restart", () => {
  const { mailer, outbox, auditPath, clock, advance } = setup();
  for (let i = 0; i < 3; i++) { mailer.send(mailer.createDraft(update({ nextUpdateHours: i + 1 })).draftId); advance(5); }
  const blocked = mailer.createDraft({ ...update(), to: "SUPPORT@tenant-b.example" });
  rejects(() => mailer.send(blocked.draftId), /this recipient \(3 emails per hour\)\. Retry in 45 minute/);
  advance(2);
  assert.ok(mailer.getDraft(blocked.draftId), "a rate-limited draft is kept until it expires");
  // new process, same outbox: still blocked
  const restarted = new Mailer(new Directory(TENANTS, CONTACTS), new Outbox(outbox.path), new JsonlFile(auditPath), () => new Date(clock.t));
  rejects(() => restarted.send(restarted.createDraft(update()).draftId), /Rate limit reached/);
  advance(44); // the first send has left the 1-hour window (the old draft has expired by now)
  assert.match(restarted.send(restarted.createDraft(update()).draftId).messageId, /^MSG-/);
});

test("per-tenant limit (10/hour) applies across recipients", () => {
  const { mailer, outbox } = setup();
  // 9 earlier sends to other tenant-a addresses within the hour (written straight to the outbox)
  for (let i = 0; i < 9; i++) {
    outbox.append({ messageId: `MSG-0000000${i}`, sentAt: new Date(NOW.getTime() - 20 * 60_000).toISOString(), tenantId: "tenant-a", to: `user${i}@tenant-a.example`, subject: "s", body: "b", templateId: "incident-update", jiraKey: "INC-1", dedupeKey: `k${i}`, draftId: "DFT-00000000" });
  }
  assert.match(mailer.send(mailer.createDraft(ack()).draftId).messageId, /^MSG-/); // 10th is allowed
  const cto = mailer.createDraft({ ...ack({ contactName: "Marcus Webb" }), to: "cto@tenant-a.example" });
  rejects(() => mailer.send(cto.draftId), /tenant tenant-a \(10 emails per hour\)\. Retry in 40 minute/);
  // other tenants are unaffected
  assert.match(mailer.send(mailer.createDraft(update()).draftId).messageId, /^MSG-/);
});

// ── audit ──────────────────────────────────────────────────────
test("audit log records drafts, sends, cancels and rejections without raw addresses", () => {
  const { mailer, auditPath } = setup();
  mailer.send(mailer.createDraft(ack()).draftId);
  mailer.cancel(mailer.createDraft(ack()).draftId);
  try { mailer.createDraft(ack({ summary: "ops@acme-corp.example sees 502s" })); } catch {}
  try { mailer.createDraft({ ...ack(), to: "support@tenant-b.example" }); } catch {}
  const text = readFileSync(auditPath, "utf8");
  const lines = text.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.event), ["draft", "send", "draft", "cancelled", "rejected", "rejected"]);
  assert.equal(lines[1].toDomain, "tenant-a.example");
  assert.ok(!/@/.test(text), "no email address may appear in the audit log");
  assert.match(lines[5].reason, /\[EMAIL\]/); // listed contacts in the reason are masked
});

// ── stdio end-to-end ───────────────────────────────────────────
test("stdio: tools, annotations, resource, draft -> cancel -> send", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, "dist", "index.js")],
    env: { ...process.env, OUTBOX_FILE: join(dir, "e2e-outbox.jsonl"), EMAIL_AUDIT_FILE: join(dir, "e2e-audit.jsonl") },
    stderr: "pipe",
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["draft_email", "list_templates", "send_email"]);
    // every schema type must be a single string, not an array such as ["string","number"]
    const types = [];
    JSON.stringify(tools.map((t) => t.inputSchema), (k, v) => (k === "type" && types.push(v), v));
    assert.ok(types.every((t) => typeof t === "string"), `type arrays found: ${JSON.stringify(types)}`);
    const send = tools.find((t) => t.name === "send_email");
    assert.equal(send.annotations.destructiveHint, true);
    assert.equal(send.annotations.openWorldHint, true);

    const res = await client.readResource({ uri: "email://templates" });
    assert.equal(JSON.parse(res.contents[0].text).templates.length, 4);

    const bad = await client.callTool({ name: "draft_email", arguments: update({ nextUpdateHours: "4 hours" }) });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /whole number/);

    // a number is still accepted and converted before the integer check
    const draft = JSON.parse((await client.callTool({ name: "draft_email", arguments: update({ nextUpdateHours: 4 }) })).content[0].text);
    assert.equal(draft.to, "Lena Fischer <support@tenant-b.example>");
    assert.match(draft.body, /next update within 4 hours\./);

    const cancelled = JSON.parse((await client.callTool({ name: "send_email", arguments: { draftId: draft.draftId, confirmSend: false } })).content[0].text);
    assert.equal(cancelled.status, "not sent");
    const sent = JSON.parse((await client.callTool({ name: "send_email", arguments: { draftId: draft.draftId, confirmSend: true } })).content[0].text);
    assert.equal(sent.status, "sent (mock delivery)");
    const again = await client.callTool({ name: "send_email", arguments: { draftId: draft.draftId, confirmSend: true } });
    assert.equal(again.isError, true);
  } finally {
    await client.close();
  }
});
