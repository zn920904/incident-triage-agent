// Tests for docs-mcp. Run with: npm test (builds first, then uses node:test against dist/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { loadConfig } from "../dist/config.js";
import { loadDocs } from "../dist/docs/loader.js";
import { DocStore } from "../dist/docs/store.js";
import { redactSecrets } from "../dist/docs/redact.js";
import { tokenize } from "../dist/docs/tokenize.js";

const KB = resolve(import.meta.dirname, "..", "..", "..", "docs", "kb");
const docs = loadDocs(KB);
const store = new DocStore(docs);
const top = (q, opts) => store.search(q, opts).map((h) => h.doc.slug);

// ── corpus and search ──────────────────────────────────────────
test("loads every sample document", () => {
  assert.equal(docs.length, 15);
  assert.deepEqual(Object.fromEntries(Object.entries(store.list().byType).map(([k, v]) => [k, v.length])), { runbook: 10, postmortem: 2, faq: 3 });
});

test("tokenizer keeps error codes whole and also emits their parts", () => {
  assert.deepEqual(tokenize("ERR-429 on the API"), ["err-429", "err", "429", "api"]);
});

test("incident symptoms find the matching runbook first", () => {
  const cases = {
    "webhook 502 bad gateway": "webhook-502-bad-gateway", // INC-7
    "webhooks delayed queue backlog": "webhook-delivery-delays", // INC-9
    "search missing results after reindex": "search-reindex-missing-results", // INC-6
    "login timeout sso": "login-timeouts", // INC-4
    "csv export timeout": "csv-export-timeouts", // INC-8
    "payments 500 after deploy": "payments-api-5xx", // INC-5
    "429": "api-rate-limits-err-429",
  };
  for (const [q, slug] of Object.entries(cases)) assert.equal(top(q)[0], slug, q);
});

test("filters narrow results and unknown words return nothing", () => {
  assert.deepEqual(top("webhook", { type: "postmortem" }), ["2026-10-webhook-backlog"]);
  assert.ok(top("timeout", { errorCode: "504" }).every((s) => store.get(s).errorCodes.includes("504")));
  assert.deepEqual(top("zzqx"), []);
});

// ── regression: BM25F against the earlier term-frequency scorer ─
// Legacy scoring: title +5, tag +3, summary +2, body +1 per query term, with no IDF.
// "api" appears in many docs, so the legacy scorer lets it outweigh the rare, meaningful term.
const legacy = (q) =>
  docs
    .map((d) => {
      let s = 0;
      for (const t of new Set(tokenize(q))) {
        if (tokenize(d.title).includes(t)) s += 5;
        if (d.tags.includes(t)) s += 3;
        if (tokenize(d.summary).includes(t)) s += 2;
        if (tokenize(d.content).includes(t)) s += 1;
      }
      return { slug: d.slug, s };
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)[0]?.slug;

test("IDF stops a common term from beating a rare one", () => {
  for (const [q, want] of [["api certificate", "tls-handshake-failures"], ["api expiry", "certificate-expiry"], ["api on-call", "sla-and-escalation"]]) {
    assert.equal(legacy(q), "api-rate-limits-err-429", `legacy scorer should pick the API doc for "${q}"`);
    assert.equal(top(q)[0], want, `BM25F for "${q}"`);
  }
});

// ── related docs ───────────────────────────────────────────────
test("related docs: author links first, then shared tags, with excludes", () => {
  const r = store.related("webhook-502-bad-gateway", 5);
  assert.deepEqual(r.results.slice(0, 3).map((x) => x.source), ["related", "related", "related"]);
  assert.ok(r.results.slice(3).every((x) => x.source === "search"));
  const ex = store.related("webhook-502-bad-gateway", 3, ["gateway-503-504-timeouts"]);
  assert.ok(!ex.results.some((x) => x.slug === "gateway-503-504-timeouts"));
  assert.equal(store.related("nope"), undefined);
});

test("related docs: a generic tag alone is not a relation", () => {
  // search-reindex shares only the "incident" tag (in more than half of all docs) with others
  assert.deepEqual(store.related("search-reindex-missing-results", 3).results, []);
});

// ── loader safety ──────────────────────────────────────────────
test("loader skips unsafe or invalid files", () => {
  const root = mkdtempSync(join(tmpdir(), "docs-mcp-"));
  const outside = mkdtempSync(join(tmpdir(), "docs-mcp-outside-"));
  const fm = (title, extra = "") => `---\ntitle: ${title}\n${extra}---\nBody text.\n`;
  try {
    mkdirSync(join(root, "runbooks"));
    writeFileSync(join(root, "runbooks", "good-doc.md"), fm("Good", "related: [missing-doc]\n"));
    writeFileSync(join(root, "runbooks", "Bad Name.md"), fm("Bad name"));
    writeFileSync(join(root, "runbooks", "no-frontmatter.md"), "# Just Markdown\n");
    writeFileSync(join(root, "runbooks", "notes.txt"), fm("Not markdown"));
    writeFileSync(join(root, "runbooks", "huge-doc.md"), fm("Huge") + "x".repeat(210 * 1024));
    writeFileSync(join(root, "untyped.md"), fm("No type and no typed folder"));
    writeFileSync(join(root, ".hidden.md"), fm("Hidden"));
    writeFileSync(join(outside, "secret.md"), fm("Secret", "type: faq\n"));
    symlinkSync(join(outside, "secret.md"), join(root, "runbooks", "escape.md"));
    symlinkSync(outside, join(root, "linked-dir"));

    const loaded = loadDocs(root);
    assert.deepEqual(loaded.map((d) => d.slug), ["good-doc"]);
    assert.equal(loaded[0].type, "runbook"); // taken from the folder name
    assert.equal(loaded[0].summary, "Body text."); // first paragraph when summary is missing
    assert.deepEqual(new DocStore(loaded).related("good-doc").missingRelated, ["missing-doc"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("loader checks the resolved path: links to hidden or non-Markdown files are skipped", () => {
  // The listed name is ordinary; only the target is hidden or the wrong type
  const root = mkdtempSync(join(tmpdir(), "docs-mcp-"));
  const fm = (title) => `---\ntitle: ${title}\ntype: faq\n---\nDATABASE_URL=postgres://admin:hunter2@db:5432/prod\n`;
  try {
    mkdirSync(join(root, "faq"));
    mkdirSync(join(root, ".private"));
    mkdirSync(join(root, "faq", ".drafts"));
    writeFileSync(join(root, "faq", "good-doc.md"), "---\ntitle: Good\n---\nBody text.\n");
    writeFileSync(join(root, ".private", "secrets.md"), fm("Secrets"));
    writeFileSync(join(root, "faq", ".drafts", "draft.md"), fm("Draft"));
    writeFileSync(join(root, ".env.md"), fm("Env"));
    writeFileSync(join(root, "faq", "config.txt"), fm("Config"));
    symlinkSync(join("..", ".private", "secrets.md"), join(root, "faq", "public-note.md"));
    symlinkSync(join(".drafts", "draft.md"), join(root, "faq", "release-notes.md"));
    symlinkSync(join("..", ".env.md"), join(root, "faq", "settings.md"));
    symlinkSync(join(root, ".private"), join(root, "faq", "shared"));
    symlinkSync("config.txt", join(root, "faq", "config-doc.md"));

    const loaded = loadDocs(root);
    assert.deepEqual(loaded.map((d) => d.slug), ["good-doc"]);
    assert.ok(!JSON.stringify(loaded).includes("hunter2"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loader still works when the docs root itself sits under a dot-folder", () => {
  const parent = mkdtempSync(join(tmpdir(), "docs-mcp-"));
  const root = join(parent, ".checkout", "kb");
  try {
    mkdirSync(join(root, "faq"), { recursive: true });
    mkdirSync(join(root, "faq", ".cache"));
    writeFileSync(join(root, "faq", "good-doc.md"), "---\ntitle: Good\n---\nBody text.\n");
    writeFileSync(join(root, "faq", ".cache", "cached.md"), "---\ntitle: Cached\n---\nBody text.\n");
    assert.deepEqual(loadDocs(root).map((d) => d.slug), ["good-doc"]); // a dot-folder inside the root is still refused
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("credentials in a document body are redacted", () => {
  const cases = {
    "DATABASE_URL=postgres://u:p@db:5432/x": "DATABASE_URL=<secret>",
    "url: mongodb+srv://u:p@cluster0.example.net/app": "url: <secret>",
    'key = "sk_live_0000000000000000"': 'key = "<secret>"',
    "AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP": "AWS_ACCESS_KEY_ID=<secret>",
    "token ghp_0123456789abcdefghijklmnopqrstuvwxyz": "token <secret>",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlLXZhbHVl": "Authorization: Bearer <secret>",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----": "<secret>",
  };
  for (const [input, expected] of Object.entries(cases)) assert.equal(redactSecrets(input).text, expected, input);
  // ordinary runbook text is left alone
  const plain = "Check the X-Webhook-Signature header, then retry with POST /v1/webhooks/replay. ERR-429 means 600 req/min.";
  assert.deepEqual(redactSecrets(plain), { text: plain, count: 0 });

  const root = mkdtempSync(join(tmpdir(), "docs-mcp-"));
  try {
    mkdirSync(join(root, "runbooks"));
    writeFileSync(join(root, "runbooks", "db-failover.md"), "---\ntitle: DB failover\n---\nConnect with postgres://admin:hunter2@db:5432/prod and run the check.\n");
    assert.equal(loadDocs(root)[0].content, "Connect with <secret> and run the check.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("config rejects a missing DOCS_DIR and a non-https base URL", () => {
  assert.throws(() => loadConfig({ DOCS_DIR: "/no/such/dir" }), /does not exist/);
  assert.throws(() => loadConfig({ DOCS_DIR: KB, DOCS_BASE_URL: "http://example.com" }), /https/);
  assert.equal(loadConfig({ DOCS_DIR: KB, DOCS_BASE_URL: "https://example.com/kb/" }).baseUrl, "https://example.com/kb");
});

// ── end to end over stdio ──────────────────────────────────────
test("MCP server: tools, resources and errors over stdio", async () => {
  const client = new Client({ name: "docs-mcp-test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve(import.meta.dirname, "..", "dist", "index.js")], env: { ...process.env, DOCS_DIR: KB }, stderr: "ignore" }));
  try {
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), ["get_doc", "list_docs", "read_learnings", "search_docs", "suggest_related_docs", "write_learnings"]);
    assert.deepEqual(tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name), ["write_learnings"]); // the only tool that writes (a local notes file)

    const search = JSON.parse((await client.callTool({ name: "search_docs", arguments: { query: "webhook 502" } })).content[0].text);
    assert.equal(search.results[0].slug, "webhook-502-bad-gateway");

    // get_doc pages the body: at most 120 lines per call, with the next start when more remain
    const whole = JSON.parse((await client.callTool({ name: "get_doc", arguments: { slug: "webhook-502-bad-gateway" } })).content[0].text);
    const total = whole.lines.total;
    assert.deepEqual(whole.lines, { start: 1, end: total, total });
    assert.equal(whole.next, undefined);
    const page1 = JSON.parse((await client.callTool({ name: "get_doc", arguments: { slug: "webhook-502-bad-gateway", lines: 5 } })).content[0].text);
    assert.deepEqual([page1.lines.start, page1.lines.end, page1.next], [1, 5, 6]);
    assert.match(page1.note, new RegExp(`^${total - 5} more lines: call again with start 6$`));
    const page2 = JSON.parse((await client.callTool({ name: "get_doc", arguments: { slug: "webhook-502-bad-gateway", start: 6 } })).content[0].text);
    assert.equal(page1.content + "\n" + page2.content, whole.content); // the pages join back into the whole body
    const pastEnd = await client.callTool({ name: "get_doc", arguments: { slug: "webhook-502-bad-gateway", start: 999 } });
    assert.equal(pastEnd.isError, true);
    assert.match(pastEnd.content[0].text, /start must be between 1 and/);
    // over the cap: refused by the schema before the handler runs (JSON-RPC -32602)
    const tooMany = await client.callTool({ name: "get_doc", arguments: { slug: "webhook-502-bad-gateway", lines: 500 } }).catch((e) => e);
    assert.match(String(tooMany.message ?? tooMany.content?.[0]?.text), /-32602|Input validation/);

    const missing = await client.callTool({ name: "get_doc", arguments: { slug: "nope" } });
    assert.equal(missing.isError, true);
    const traversal = await client.callTool({ name: "get_doc", arguments: { slug: "../../etc/passwd" } });
    assert.equal(traversal.isError, true); // rejected by the slug pattern before any lookup

    assert.equal((await client.listResources()).resources.length, 16); // index + 15 docs
    const doc = await client.readResource({ uri: "docs://login-timeouts" });
    assert.match(doc.contents[0].text, /^# Login timeouts for a tenant/);
    await assert.rejects(client.readResource({ uri: "docs://nope" }), (e) => e.code === -32002);
  } finally {
    await client.close();
  }
});
