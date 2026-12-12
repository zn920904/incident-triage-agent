// Confirm before write: a preview writes nothing, a token runs exactly the write it was issued for for
// 5 minutes, and with elicitation the person's answer decides. Mock mode only, never Jira Cloud.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { TOKEN_TTL_MS, WriteRefused, canonical, sign, verify } from "../dist/confirm.js";

const ROOT = resolve(import.meta.dirname, "..");
for (const k of ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"]) delete process.env[k]; // mock mode
const env = { ...process.env, JIRA_PROJECT_KEY: "INC", MCP_LOG_FILE: "off" };

// elicit: undefined = a client without elicitation; otherwise the answer the "person" gives every time
async function connect(elicit) {
  const client = new Client({ name: "confirm-test", version: "1.0.0" }, { capabilities: elicit ? { elicitation: {} } : {} });
  const asked = [];
  if (elicit) client.setRequestHandler(ElicitRequestSchema, async (req) => { asked.push(req.params.message); return elicit; });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], env, stderr: "ignore" }));
  const call = (name, args) => client.callTool({ name, arguments: args });
  const comments = async (key) => JSON.parse((await call("get_issue", { key })).content[0].text).commentCount;
  return { client, call, comments, asked };
}
const txt = (r) => r.content[0].text;
const tokenOf = (r) => txt(r).match(/confirm: "([^"]+)"/)?.[1];
const clients = [];
after(async () => { for (const c of clients) await c.client.close(); });
const open = async (elicit) => { const c = await connect(elicit); clients.push(c); return c; };

// ── the token, without a server ────────────────────────────────
test("a token runs exactly the write it was issued for, for 5 minutes", () => {
  const p = canonical("add_comment", { key: "INC-4", body: "evidence" });
  const t0 = 1_800_000_000_000;
  const token = sign(p, t0);
  verify(p, token, t0 + 4 * 60_000); // 4 minutes later: fine
  assert.throws(() => verify(p, token, t0 + 6 * 60_000), /confirm token expired \(5 minutes\)/);
  assert.throws(() => verify(canonical("add_comment", { key: "INC-4", body: "evidence!" }), token, t0), /does not match this exact write/);
  assert.throws(() => verify(canonical("create_bug", { key: "INC-4", body: "evidence" }), token, t0), WriteRefused); // bound to the tool too
  // the expiry is not secret but cannot be changed: a later expiry with the old MAC is a mismatch, not "expired"
  const [, mac] = token.split(".");
  assert.throws(() => verify(p, `${t0 + 10 * TOKEN_TTL_MS}.${mac}`, t0 + 6 * 60_000), /does not match/);
  assert.throws(() => verify(p, "garbage", t0), /does not match/);
});

test("canonical form ignores key order and undefined values, nothing else", () => {
  assert.equal(canonical("t", { b: 1, a: [{ y: 2, x: 1 }], c: undefined }), canonical("t", { a: [{ x: 1, y: 2 }], b: 1 }));
  assert.notEqual(canonical("t", { a: "x" }), canonical("t", { a: "X" }));
});

// ── through the real tool, over stdio ──────────────────────────
test("a preview writes nothing; the same arguments with its token write once", async () => {
  const s = await open();
  const before = await s.comments("INC-4");
  const preview = await s.call("add_comment", { key: "INC-4", body: "Preview only: evidence from triage" });
  assert.match(txt(preview), /^This comment has NOT been posted\. Preview:/);
  assert.match(txt(preview), /issue: INC-4 /);
  assert.equal(await s.comments("INC-4"), before);
  const written = JSON.parse(txt(await s.call("add_comment", { key: "INC-4", body: "Preview only: evidence from triage", confirm: tokenOf(preview) })));
  assert.equal(written.confirmedBy, "token");
  assert.equal(await s.comments("INC-4"), before + 1);
});

test("a token for one comment does not post another, and a token from another process posts nothing", async () => {
  const s = await open();
  const before = await s.comments("INC-5");
  const token = tokenOf(await s.call("add_comment", { key: "INC-5", body: "The comment the person saw" }));
  const swapped = await s.call("add_comment", { key: "INC-5", body: "A different comment the model wrote afterwards", confirm: token });
  assert.equal(swapped.isError, true);
  assert.equal(txt(swapped), "refused: confirm token does not match this exact write: preview it again");
  const other = await open(); // a new server process has a new secret
  const foreign = await other.call("add_comment", { key: "INC-5", body: "The comment the person saw", confirm: token });
  assert.match(txt(foreign), /^refused: confirm token does not match/);
  assert.equal(await s.comments("INC-5"), before);
});

test("what one token accepts: the schema's trimming and key case, nothing more", async () => {
  const s = await open();
  const token = tokenOf(await s.call("add_comment", { key: "INC-6", body: "Exact text" }));
  // trimmed and upper-cased by the schema before signing, so these are the same write
  assert.equal((await s.call("add_comment", { key: "inc-6", body: "  Exact text  ", confirm: token })).isError, undefined);
  for (const body of ["exact text", "Exact text.", "Exact  text"]) {
    const t = tokenOf(await s.call("add_comment", { key: "INC-6", body: "Exact text" }));
    assert.equal((await s.call("add_comment", { key: "INC-6", body, confirm: t })).isError, true, body);
  }
});

test("refusals come before anyone is asked: a missing issue (Jira) and a duplicate bug (this server)", async () => {
  const s = await open({ action: "accept", content: { write: true } });
  const missing = await s.call("add_comment", { key: "INC-999", body: "Evidence for an issue that does not exist" });
  assert.equal(missing.isError, true);
  assert.match(txt(missing), /^jira refused: /);
  const title = (await s.call("search_issues", { unresolvedOnly: true, issueType: "Bug", maxResults: 1 })).content[0].text;
  const dupSummary = JSON.parse(title).issues[0].summary;
  const dup = await s.call("create_bug", { summary: dupSummary, description: "Same incident reported again", priority: "Low" });
  assert.match(txt(dup), /^refused: an unresolved bug with this summary already exists: INC-\d+/);
  assert.equal(s.asked.length, 0); // the person was never asked to approve either
});

test("elicitation: the person's yes writes in one call; no, decline and cancel write nothing", async () => {
  const yes = await open({ action: "accept", content: { write: true } });
  const before = await yes.comments("INC-4");
  const r = await yes.call("add_comment", { key: "INC-4", body: "Approved by the person in the client" });
  assert.match(txt(r), /^confirmed by the user; written:/);
  assert.equal(JSON.parse(txt(r).split("\n").slice(1).join("\n")).confirmedBy, "user");
  assert.match(yes.asked[0], /This comment has NOT been posted[\s\S]*Write it\?$/);
  assert.equal(await yes.comments("INC-4"), before + 1);

  for (const [answer, said] of [[{ action: "accept", content: { write: false } }, "no"], [{ action: "decline" }, "decline"], [{ action: "cancel" }, "cancel"]]) {
    const s = await open(answer);
    const n = await s.comments("INC-4");
    const res = await s.call("add_comment", { key: "INC-4", body: "The person did not approve this" });
    assert.equal(res.isError, undefined); // a decision, not a failure
    assert.match(txt(res), new RegExp(`not written: the user said ${said}$`));
    assert.match(txt(res), /^This comment has NOT been posted/); // the preview comes back so the model can report it
    assert.equal(await s.comments("INC-4"), n);
  }
});

test("create_bug: the preview shows the priority from the SLA policy and similar open bugs", async () => {
  const s = await open();
  const args = { summary: "Confirm test: webhook retries exhausted for tenant-z", description: "Retries exhausted after 5 attempts", tenantTier: "enterprise", impact: "outage", labels: ["tenant-z", "webhook"] };
  const preview = await s.call("create_bug", args);
  assert.match(txt(preview), /^This bug has NOT been created\. Preview:/);
  assert.match(txt(preview), /priority: Highest \(sla-policy \(enterprise × outage\)\); first response 15 min, resolution 4 h/);
  assert.match(txt(preview), /similar open bugs: /);
  const created = JSON.parse(txt(await s.call("create_bug", { ...args, confirm: tokenOf(preview) })));
  assert.equal(created.created.priority, "Highest");
  // the same token again: the write ran, so the duplicate check now refuses it
  assert.match(txt(await s.call("create_bug", { ...args, confirm: tokenOf(preview) })), /^refused: an unresolved bug with this summary already exists/);
});
