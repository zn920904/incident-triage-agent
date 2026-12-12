#!/usr/bin/env node
// Loads the generated application logs into Elasticsearch and creates the read-only user log-mcp connects as.
//
//   node --env-file=.env --env-file=servers/log-mcp/.env scripts/seed-elk.mjs [--file <app-logs.jsonl>]
//
// Two .env files on purpose: the elastic superuser password (ELASTIC_PASSWORD) lives in the repo root .env,
// used only by Docker Compose and this script; log-mcp's .env holds only the reader's password (ES_PASSWORD).
// The MCP server never has the superuser password in its environment.
//
// Steps: wait for the cluster, recreate the index with a strict mapping, bulk-load, create the role and user,
// then prove the user can read the index and nothing else. Exits 1 if any step or check fails.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const ROLE = "triage_logs_read";
const BATCH = 1000;

// strict: a field the mapping does not list is rejected, so a typo or a new field cannot slip in unmapped.
// tenant_id and the other filter fields are keywords (exact match). PII fields have no index and no doc values
// (since 8.1 doc values alone make a keyword searchable): they come back in _source for masking, but no query,
// even one sent straight to Elasticsearch, can search, sort or aggregate on them.
export const MAPPING = {
  dynamic: "strict",
  properties: {
    timestamp: { type: "date" },
    tenant_id: { type: "keyword" },
    service: { type: "keyword" },
    level: { type: "keyword" },
    message: { type: "text" },
    requestId: { type: "keyword" },
    method: { type: "keyword" },
    route: { type: "keyword" },
    status: { type: "integer" },
    errorCode: { type: "keyword" },
    latencyMs: { type: "integer" },
    upstream: { type: "keyword" },
    userEmail: { type: "keyword", index: false, doc_values: false },
    clientIp: { type: "keyword", index: false, doc_values: false },
    stackTrace: { type: "text", index: false }, // returned for fingerprinting, never searched
  },
};

export function settingsFrom(env) {
  const need = (k) => {
    if (!env[k]) throw new Error(`${k} is not set (see .env.example and servers/log-mcp/.env.example)`);
    return env[k];
  };
  const s = {
    url: (env.ES_URL || "http://127.0.0.1:9200").replace(/\/+$/, ""),
    index: env.ES_INDEX || "app-logs",
    adminPassword: need("ELASTIC_PASSWORD"),
    reader: env.ES_USERNAME || "triage_reader",
    readerPassword: need("ES_PASSWORD"),
  };
  if (s.reader === "elastic") throw new Error("ES_USERNAME must not be elastic: log-mcp connects as a read-only user");
  if (s.readerPassword === s.adminPassword) throw new Error("ES_PASSWORD (reader) must differ from ELASTIC_PASSWORD (superuser)");
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(s.index)) throw new Error(`ES_INDEX is not a plain index name: "${s.index}"`);
  return s;
}

export function client(url, user, password) {
  const auth = "Basic " + Buffer.from(`${user}:${password}`).toString("base64");
  return async (method, path, body, ndjson = false) => {
    const res = await fetch(url + path, {
      method,
      headers: { authorization: auth, "content-type": ndjson ? "application/x-ndjson" : "application/json" },
      body: body === undefined ? undefined : ndjson ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
}

export async function seed(s, records, { log = console.log, waitMs = 90_000 } = {}) {
  const admin = client(s.url, "elastic", s.adminPassword);
  const reader = client(s.url, s.reader, s.readerPassword);
  const must = (r, what) => {
    if (r.status >= 300) throw new Error(`${what} failed: HTTP ${r.status} ${r.body?.error?.type ?? ""}`.trim());
    return r.body;
  };

  // 1. wait for the cluster (a fresh container needs 20-60 seconds)
  const deadline = Date.now() + waitMs;
  for (;;) {
    const r = await admin("GET", "/_cluster/health").catch(() => null);
    if (r?.status === 401) throw new Error("Elasticsearch rejected ELASTIC_PASSWORD (it is fixed when the data volume is first created)");
    if (r?.status === 200 && ["green", "yellow"].includes(r.body.status)) { log(`cluster: ${r.body.status}`); break; }
    if (Date.now() > deadline) throw new Error(`Elasticsearch did not become ready at ${s.url}. Is it running? docker compose ps`);
    await new Promise((res) => setTimeout(res, 2000));
  }

  // 2. recreate the index: the logs are generated relative to now, so old copies are replaced, not merged
  const del = await admin("DELETE", `/${s.index}`);
  if (del.status !== 404) must(del, "delete index");
  must(await admin("PUT", `/${s.index}`, { settings: { number_of_shards: 1, number_of_replicas: 0 }, mappings: MAPPING }), "create index");
  log(`index ${s.index}: ${del.status === 404 ? "created" : "replaced"} (strict mapping, PII fields not indexed)`);

  // 3. bulk load; a rejected document stops the run instead of leaving a partial index unnoticed
  for (let i = 0; i < records.length; i += BATCH) {
    const body = records.slice(i, i + BATCH).map((r) => `{"index":{}}\n${JSON.stringify(r)}\n`).join("");
    const res = must(await admin("POST", `/${s.index}/_bulk`, body, true), "bulk load");
    const bad = (res.items ?? []).filter((x) => x.index?.status >= 300);
    if (res.errors || bad.length) throw new Error(`bulk load: ${bad.length} documents rejected, first: ${bad[0]?.index?.error?.type} ${bad[0]?.index?.error?.reason ?? ""}`);
  }
  must(await admin("POST", `/${s.index}/_refresh`), "refresh");
  log(`loaded: ${records.length} records`);

  // 4. read-only role and user (both are created or updated, so running again resets the password)
  must(await admin("PUT", `/_security/role/${ROLE}`, { cluster: [], indices: [{ names: [s.index], privileges: ["read"] }] }), "create role");
  must(await admin("PUT", `/_security/user/${s.reader}`, { password: s.readerPassword, roles: [ROLE], full_name: "log-mcp (read-only)" }), "create user");
  log(`user ${s.reader}: role ${ROLE} (read on ${s.index} only)`);

  // 5. prove it: the reader sees every record, and cannot write, create an index or manage users
  const checks = [];
  const count = await reader("POST", `/${s.index}/_count`, {});
  checks.push([`reader counts ${records.length} records`, count.status === 200 && count.body.count === records.length, `HTTP ${count.status}, count ${count.body.count}`]);
  const write = await reader("POST", `/${s.index}/_doc`, { tenant_id: "tenant-a", message: "probe" });
  checks.push(["reader cannot write", write.status === 403, `HTTP ${write.status}`]);
  const create = await reader("PUT", "/triage-probe", {});
  checks.push(["reader cannot create an index", create.status === 403, `HTTP ${create.status}`]);
  const users = await reader("PUT", "/_security/user/probe", { password: "probe-password", roles: ["superuser"] });
  checks.push(["reader cannot manage users", users.status === 403, `HTTP ${users.status}`]);
  for (const [name, ok, got] of checks) log(`${ok ? "ok" : "FAILED"}: ${name}${ok ? "" : ` (${got})`}`);
  return checks.every(([, ok]) => ok);
}

export function readRecords(file) {
  const out = [];
  let skipped = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { skipped++; }
  }
  if (skipped) console.error(`skipped ${skipped} lines that are not JSON`);
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const i = args.indexOf("--file");
  const file = i >= 0 ? resolve(args[i + 1]) : join(REPO, "data", "generated", "app-logs.jsonl");
  try {
    const s = settingsFrom(process.env);
    const records = readRecords(file);
    if (!records.length) throw new Error(`no records in ${file}. Run "npm run generate" in servers/log-mcp first.`);
    console.log(`seeding ${records.length} records from ${file} into ${s.url}/${s.index}`);
    process.exit((await seed(s, records)) ? 0 : 1);
  } catch (err) {
    console.error(`seed-elk: ${err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
