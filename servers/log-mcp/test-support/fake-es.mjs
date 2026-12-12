// A small in-memory stand-in for the parts of the Elasticsearch REST API that log-mcp and scripts/seed-elk.mjs
// use: index create/delete, _bulk, _refresh, _search (the bool/filter subset buildQuery emits, plus terms/min/max
// aggregations), _count, _doc, users, roles and basic auth. It evaluates queries for real, so tests can compare
// its results with the JSONL adapter's. It is not Elasticsearch: the live test (elk.live.test.mjs) covers that.
import { createServer } from "node:http";

const err = (status, type) => ({ status, body: { error: { type, reason: type }, status } });

function matches(doc, clause) {
  const [kind, spec] = Object.entries(clause)[0];
  const [field, arg] = Object.entries(spec)[0];
  const v = doc[field];
  if (kind === "term") {
    if (arg && typeof arg === "object") {
      return arg.case_insensitive ? String(v ?? "").toLowerCase() === String(arg.value).toLowerCase() : v === arg.value;
    }
    return v === arg;
  }
  if (kind === "terms") return arg.includes(v);
  if (kind === "range") {
    const t = Date.parse(v);
    return (arg.gte === undefined || t >= Date.parse(arg.gte)) && (arg.lte === undefined || t <= Date.parse(arg.lte));
  }
  throw new Error(`fake-es: unsupported clause ${kind}`);
}

export async function startFakeEs({ password = "elastic-pw" } = {}) {
  const users = new Map([["elastic", { password, roles: ["superuser"] }]]);
  const roles = new Map();
  const indices = new Map(); // name -> { mappings, docs }
  const requests = []; // { method, path, user, body } for assertions
  const extraHits = []; // hits appended to every search response (to test the adapter's own checks)

  const can = (user, action, index) => {
    const u = users.get(user);
    if (u.roles.includes("superuser")) return true;
    if (action === "admin") return false; // cluster and security APIs: superuser only here
    // an index privilege: "read" or "write" on that index, or "all"
    return u.roles.some((r) => roles.get(r)?.indices?.some((i) => i.names.includes(index) && (i.privileges.includes(action) || i.privileges.includes("all"))));
  };

  function search(index, body) {
    const docs = indices.get(index).docs.filter((d) => (body.query?.bool?.filter ?? []).every((c) => matches(d, c)));
    docs.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
    const res = { hits: { total: { value: docs.length, relation: "eq" }, hits: [] } };
    const cap = typeof body.track_total_hits === "number" ? body.track_total_hits : Infinity;
    if (docs.length > cap) res.hits.total = { value: cap, relation: "gte" };
    res.hits.hits = [...docs.slice(0, body.size ?? 10), ...extraHits].map((d) => ({ _index: index, _source: d }));
    if (body.aggs) {
      res.aggregations = {};
      for (const [name, agg] of Object.entries(body.aggs)) {
        if (agg.terms) {
          const counts = new Map();
          for (const d of docs) counts.set(d[agg.terms.field], (counts.get(d[agg.terms.field]) ?? 0) + 1);
          res.aggregations[name] = { buckets: [...counts].map(([key, doc_count]) => ({ key, doc_count })) };
        } else {
          const times = docs.map((d) => Date.parse(d[(agg.min ?? agg.max).field]));
          res.aggregations[name] = { value: times.length ? (agg.min ? Math.min(...times) : Math.max(...times)) : null };
        }
      }
    }
    return res;
  }

  function handle(method, path, user, raw) {
    const parts = path.split("?")[0].split("/").filter(Boolean).map(decodeURIComponent);
    const body = raw && !path.includes("_bulk") ? JSON.parse(raw) : undefined;
    requests.push({ method, path, user, body });
    if (method === "GET" && parts[0] === "_cluster") return { status: 200, body: { status: "green" } };
    if (parts[0] === "_security") {
      if (!can(user, "admin")) return err(403, "security_exception");
      if (parts[1] === "role") { roles.set(parts[2], body); return { status: 200, body: { role: { created: true } } }; }
      if (parts[1] === "user" && method === "PUT") { users.set(parts[2], { password: body.password, roles: body.roles }); return { status: 200, body: { created: true } }; }
      return { status: 200, body: {} };
    }
    if (parts[0] === "_bulk" || parts[1] === "_bulk") {
      if (!can(user, "write")) return err(403, "security_exception");
      const lines = raw.split("\n").filter(Boolean);
      const items = [];
      for (let i = 0; i < lines.length; i += 2) {
        const index = JSON.parse(lines[i]).index._index ?? parts[0];
        const doc = JSON.parse(lines[i + 1]);
        const idx = indices.get(index);
        const props = idx?.mappings?.properties ?? {};
        const unknown = Object.keys(doc).find((k) => !(k in props));
        if (!idx) items.push({ index: { status: 404, error: { type: "index_not_found_exception" } } });
        else if (idx.mappings?.dynamic === "strict" && unknown) items.push({ index: { status: 400, error: { type: "strict_dynamic_mapping_exception", reason: `field [${unknown}]` } } });
        else { idx.docs.push(doc); items.push({ index: { status: 201 } }); }
      }
      return { status: 200, body: { errors: items.some((x) => x.index.status >= 300), items } };
    }
    const [index, op] = parts;
    if (!op && method === "PUT") {
      if (!can(user, "admin")) return err(403, "security_exception");
      if (indices.has(index)) return err(400, "resource_already_exists_exception");
      indices.set(index, { mappings: body?.mappings, settings: body?.settings, docs: [] });
      return { status: 200, body: { acknowledged: true } };
    }
    if (!op && method === "DELETE") {
      if (!can(user, "admin")) return err(403, "security_exception");
      if (!indices.has(index)) return err(404, "index_not_found_exception");
      indices.delete(index);
      return { status: 200, body: { acknowledged: true } };
    }
    const action = op === "_search" || op === "_count" ? "read" : "write";
    if (!can(user, action, index)) return err(403, "security_exception");
    if (!indices.has(index)) return err(404, "index_not_found_exception");
    if (op === "_refresh") return { status: 200, body: {} };
    if (op === "_count") return { status: 200, body: { count: indices.get(index).docs.length } };
    if (op === "_search") return { status: 200, body: search(index, body ?? {}) };
    if (op === "_doc") { indices.get(index).docs.push(body); return { status: 201, body: { result: "created" } }; }
    return err(400, "unsupported_in_fake");
  }

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const [, b64 = ""] = (req.headers.authorization ?? "").split(" ");
      const [user, ...pw] = Buffer.from(b64, "base64").toString().split(":");
      const out = users.get(user)?.password === pw.join(":") ? handle(req.method, req.url, user, raw) : err(401, "security_exception");
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    extraHits,
    indices,
    users,
    // Load records directly (as if seeded), with a read-only user
    load(index, docs, reader = { username: "triage_reader", password: "reader-pw" }) {
      indices.set(index, { mappings: { dynamic: "strict" }, docs: [...docs] });
      roles.set("triage_logs_read", { indices: [{ names: [index], privileges: ["read"] }] });
      users.set(reader.username, { password: reader.password, roles: ["triage_logs_read"] });
    },
    close: () => new Promise((r) => server.close(r)),
  };
}
