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
  variables: { jiraKey: "INC-7", summary: "Webhook deliveries to your endpoint are failing with 502 errors since 09:10 UTC.", impact: "degraded", ...over },
});
const update = (over = {}) => ({
  tenantId: "tenant-b",
  to: "support@tenant-b.example",
  templateId: "incident-update",
  variables: { jiraKey: "INC-8", status: "identified", update: "The search reindex stalled; we are restarting it.", nextUpdateHours: 4, ...over },
});
const rejects = (fn, re) => assert.throws(fn, (e) => e instanceof EmailError && re.test(e.message));

// ── templates and typed variables ──────────────────────────────
test("SLA promise is derived from tier x impact, and hours are pluralized correctly", () => {
  assert.equal(formatDuration(15), "15 minutes");
  assert.equal(formatDuration(60), "1 hour");
  assert.equal(formatDuration(1440), "24 hours");
  const t = findTemplate("incident-acknowledged");
  const ent = compose(t, ack({ impact: "outage" }).variables, { tier: "enterprise", recipientName: "Priya Shah", now: NOW });
  assert.match(ent.body, /next update within 15 minutes\./);
  assert.match(ent.body, /Impact level: Outage/);
  const starter = compose(t, ack({ impact: "minor" }).variables, { tier: "starter", recipientName: "Priya Shah", now: NOW });
  assert.match(starter.body, /within 24 hours\./);
  assert.equal(ent.subject, "[INC-7] We are investigating your reported issue");
  const one = compose(findTemplate("incident-update"), update({ nextUpdateHours: 1 }).variables, { tier: "professional", recipientName: "Priya Shah", now: NOW });
  assert.match(one.body, /within 1 hour\./);
  assert.match(one.subject, /Update: Cause identified, fix in progress/);
});

test("typed variables reject free text where a number or a full date is expected", () => {
  const u = findTemplate("incident-update");
  assert.throws(() => compose(u, update({ nextUpdateHours: "4 hours" }).variables, { tier: "starter", recipientName: "Priya Shah", now: NOW }), /whole number \(e\.g\. 4\)/);
  assert.throws(() => compose(u, update({ nextUpdateHours: 0 }).variables, { tier: "starter", recipientName: "Priya Shah", now: NOW }), /between 1 and 72/);
  assert.equal(compose(u, update({ nextUpdateHours: "4" }).variables, { tier: "starter", recipientName: "Priya Shah", now: NOW }).values.nextUpdateHours, 4);

  const r = findTemplate("incident-resolved");
  const base = { jiraKey: "inc-9", rootCause: "A connection pool limit in the export service.", prevention: "Raised the limit and added an alert." };
  assert.throws(() => compose(r, { ...base, resolvedDate: "March 15" }, { tier: "starter", recipientName: "Priya Shah", now: NOW }), /YYYY-MM-DD/);
  assert.throws(() => compose(r, { ...base, resolvedDate: "2026-02-30" }, { tier: "starter", recipientName: "Priya Shah", now: NOW }), /YYYY-MM-DD/);
  assert.throws(() => compose(r, { ...base, resolvedDate: "2026-12-11" }, { tier: "starter", recipientName: "Priya Shah", now: NOW }), /cannot be in the future/);
  const ok = compose(r, { ...base, resolvedDate: "2026-12-10" }, { tier: "starter", recipientName: "Priya Shah", now: NOW });
  assert.match(ok.body, /resolved on December 10, 2026\./);
  assert.equal(ok.subject, "[INC-9] Resolved"); // key normalized to upper case
});

test("all problems are reported at once: missing, unknown, invalid enum and key", () => {
  const t = findTemplate("incident-acknowledged");
  assert.throws(
    () => compose(t, { jiraKey: "seven", impact: "huge", agnetName: "x" }, { tier: "enterprise", recipientName: "Priya Shah", now: NOW }),
    (e) => /unknown variable\(s\): agnetName/.test(e.message) && /jiraKey must be a Jira key/.test(e.message) && /summary is required/.test(e.message) && /impact must be one of: outage, degraded, minor/.test(e.message)
  );
});

test("values containing PII or masked placeholders are rejected without echoing them", () => {
  const t = findTemplate("incident-acknowledged");
  // [summary, expected message, the secret that must not be echoed]
  const cases = [
    ["Failures for ops@acme-corp.example since 09:10.", /contains an email address/, "ops@acme-corp.example"],
    ["Requests from 203.0.113.42 time out.", /contains an IP address/, "203.0.113.42"],
    ["Calls with Bearer abc.def-123 fail.", /contains a token/, "abc.def-123"],
    ["Key sk_live_ABCDEFGH12 was rejected.", /contains an API key/, "sk_live_ABCDEFGH12"],
    ["Requests from [IP] were rejected.", /masked placeholder \[IP\] copied from the logs/, null], // a placeholder is not PII
    ["Call +44 20 7946 0958 for the bridge.", /contains a phone number/, "7946 0958"],
    ["Requests from 2001:db8::7334 time out.", /contains an IP address/, "2001:db8::7334"],
    ["Header Authorization: Basic dXNlcjpwYXNzd29yZA== was sent.", /contains a token/, "dXNlcjpwYXNzd29yZA=="],
    ["Ring [PHONE] for updates.", /masked placeholder \[PHONE\] copied from the logs/, null],
  ];
  for (const [summary, re, secret] of cases) {
    assert.throws(() => compose(t, ack({ summary }).variables, { tier: "enterprise", recipientName: "Priya Shah", now: NOW }), (e) => {
      assert.match(e.message, re);
      if (secret) assert.ok(!e.message.includes(secret), "error message must not echo the value");
      return true;
    });
  }
  // single pass: a placeholder inside a value is printed, not substituted
  const out = compose(t, ack({ summary: "Literal {{jiraKey}} in text." }).variables, { tier: "enterprise", recipientName: "Priya Shah", now: NOW });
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
  assert.match(d.body, /^Hi Priya,/); // greeting: first name from the contact list
  const cto = mailer.createDraft({ ...ack(), to: "cto@tenant-a.example" });
  assert.match(cto.body, /^Hi Marcus,/);
  // the name cannot be supplied by the caller
  rejects(() => mailer.createDraft(ack({ contactName: "Jordan Lee" })), /contactName cannot be supplied; the server fills it in/);
  assert.deepEqual(mailer.directory.contacts("TENANT-A").contacts.map((c) => c.name), ["Priya Shah", "Marcus Webb"]);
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
  const cto = mailer.createDraft({ ...ack(), to: "cto@tenant-a.example" });
  rejects(() => mailer.send(cto.draftId), /tenant tenant-a \(10 emails per hour\)\. Retry in 40 minute/);
  // other tenants are unaffected
  assert.match(mailer.send(mailer.createDraft(update()).draftId).messageId, /^MSG-/);
});

// ── question-answered: a reply without a Jira key ─────────────
const question = (over = {}) => ({
  tenantId: "tenant-c",
  to: "admin@tenant-c.example",
  templateId: "question-answered",
  variables: { topic: "API rate limits", answer: "Each API key can send up to 600 requests per minute. When you get a 429, wait for the Retry-After time, then retry with exponential backoff.", ...over },
});

test("question-answered needs no Jira key and greets by first name", () => {
  const { mailer } = setup();
  const d = mailer.createDraft(question());
  assert.equal(d.subject, "Re: API rate limits");
  assert.match(d.body, /^Hi Tom,\n\nThank you for your question about API rate limits\./);
  assert.match(d.body, /600 requests per minute/);
  assert.ok(!/INC-\d/.test(d.subject + d.body), "no incident reference in a question reply");
  assert.equal(d.jiraKey, undefined);
  // a Jira key is not a variable of this template
  rejects(() => mailer.createDraft(question({ jiraKey: "INC-7" })), /unknown variable\(s\): jiraKey/);
});

test("question-answered keeps every safeguard of the incident templates", () => {
  const { mailer } = setup();
  rejects(() => mailer.createDraft({ ...question(), to: "oncall@tenant-a.example" }), /not a listed contact of tenant-c/);
  rejects(() => mailer.createDraft(question({ answer: "Ask ops@acme-corp.example to raise it." })), /answer contains an email address/);
  rejects(() => mailer.createDraft(question({ answer: "Your key [API_KEY] hit the limit." })), /masked placeholder \[API_KEY\]/);
  rejects(() => mailer.createDraft(question({ topic: "x".repeat(81) })), /topic is longer than 80 characters/);
  rejects(() => mailer.createDraft(question({ answer: "" })), /answer is required/);
});

test("question replies are sent once, stored without a Jira key, flagged as repeats and rate limited", () => {
  const { mailer, outbox, advance } = setup();
  const sent = mailer.send(mailer.createDraft(question()).draftId);
  assert.equal(outbox.all()[0].jiraKey, undefined);
  assert.equal(outbox.all()[0].dedupeKey, "tenant-c/admin@tenant-c.example/question-answered/topic:api rate limits");
  assert.match(sent.messageId, /^MSG-/);
  assert.match(mailer.createDraft(question()).warnings.join(" "), /question-answered email on this topic was already sent/);
  assert.equal(mailer.createDraft(question({ topic: "Webhook retries" })).warnings.length, 0);
  // the per-recipient limit counts question replies too
  for (let i = 0; i < 2; i++) { advance(1); mailer.send(mailer.createDraft(question({ topic: `Topic ${i}` })).draftId); }
  rejects(() => mailer.send(mailer.createDraft(question({ topic: "One more" })).draftId), /this recipient \(3 emails per hour\)/);
});

// ── audit ──────────────────────────────────────────────────────
test("audit log records drafts, sends, discards and rejections without raw addresses", () => {
  const { mailer, auditPath } = setup();
  mailer.send(mailer.createDraft(ack()).draftId);
  const dropped = mailer.createDraft(ack());
  assert.deepEqual(mailer.discard(dropped.draftId), { draftId: dropped.draftId, discarded: true });
  rejects(() => mailer.send(dropped.draftId), /not found or expired/); // a discarded draft cannot be sent
  try { mailer.createDraft(ack({ summary: "ops@acme-corp.example sees 502s" })); } catch {}
  try { mailer.createDraft({ ...ack(), to: "support@tenant-b.example" }); } catch {}
  const text = readFileSync(auditPath, "utf8");
  const lines = text.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.event), ["draft", "send", "draft", "discarded", "rejected", "rejected", "rejected"]);
  assert.equal(lines[1].toDomain, "tenant-a.example");
  assert.ok(!/@/.test(text), "no email address may appear in the audit log");
  assert.equal(lines[4].stage, "send"); // the send attempt after discard
  assert.match(lines[6].reason, /\[EMAIL\]/); // listed contacts in the reason are masked
});

// ── stdio end-to-end ───────────────────────────────────────────
test("stdio: tools, annotations, resource, draft -> discard, draft -> send", async () => {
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
    assert.deepEqual(tools.map((t) => t.name).sort(), ["discard_draft", "draft_email", "list_contacts", "list_templates", "send_email"]);
    const discard = tools.find((t) => t.name === "discard_draft");
    assert.equal(discard.annotations.destructiveHint, false);
    assert.equal(discard.annotations.idempotentHint, true);
    const contacts = JSON.parse((await client.callTool({ name: "list_contacts", arguments: { tenantId: "tenant-b" } })).content[0].text);
    assert.deepEqual(contacts.contacts.map((c) => c.email), ["support@tenant-b.example"]);
    const unknown = await client.callTool({ name: "list_contacts", arguments: { tenantId: "tenant-z" } });
    assert.equal(unknown.isError, true);
    // every schema type must be a single string, not an array such as ["string","number"]
    const types = [];
    JSON.stringify(tools.map((t) => t.inputSchema), (k, v) => (k === "type" && types.push(v), v));
    assert.ok(types.every((t) => typeof t === "string"), `type arrays found: ${JSON.stringify(types)}`);
    const send = tools.find((t) => t.name === "send_email");
    assert.equal(send.annotations.destructiveHint, true);
    assert.equal(send.annotations.openWorldHint, true);

    const res = await client.readResource({ uri: "email://templates" });
    assert.equal(JSON.parse(res.contents[0].text).templates.length, 5);

    const bad = await client.callTool({ name: "draft_email", arguments: update({ nextUpdateHours: "4 hours" }) });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /whole number/);

    // a number is still accepted and converted before the integer check
    const draft = JSON.parse((await client.callTool({ name: "draft_email", arguments: update({ nextUpdateHours: 4 }) })).content[0].text);
    assert.equal(draft.to, "Lena Fischer <support@tenant-b.example>");
    assert.match(draft.body, /next update within 4 hours\./);

    // confirmSend false sends nothing and points to discard_draft
    const refused = await client.callTool({ name: "send_email", arguments: { draftId: draft.draftId, confirmSend: false } });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /Nothing was sent.*discard_draft/);
    // discard, then a discard of the same draft again is still fine
    const d1 = JSON.parse((await client.callTool({ name: "discard_draft", arguments: { draftId: draft.draftId } })).content[0].text);
    assert.equal(d1.discarded, true);
    const d2 = JSON.parse((await client.callTool({ name: "discard_draft", arguments: { draftId: draft.draftId } })).content[0].text);
    assert.equal(d2.discarded, false);
    // a fresh draft sends once
    const draft2 = JSON.parse((await client.callTool({ name: "draft_email", arguments: update({ status: "monitoring" }) })).content[0].text);
    const sent = JSON.parse((await client.callTool({ name: "send_email", arguments: { draftId: draft2.draftId, confirmSend: true } })).content[0].text);
    assert.equal(sent.status, "sent (mock delivery)");
    const again = await client.callTool({ name: "send_email", arguments: { draftId: draft2.draftId, confirmSend: true } });
    assert.equal(again.isError, true);
  } finally {
    await client.close();
  }
});
