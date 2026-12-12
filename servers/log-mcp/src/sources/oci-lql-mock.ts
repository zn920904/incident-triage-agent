// OCI Logging mock: the same LogSource contract, answered the way an OCI Logging search would be.
// Each LogQuery is written as an LQL-style search string (toLql), and that string is then parsed and run against
// local records (runLql). The string is what executes, not decoration: a quoting mistake in toLql changes the
// results, and the tests check that a value cannot break out of its quotes.
// The time window is passed separately, as the OCI search API takes timeStart/timeEnd outside the query.
// LQL-style, not the full language: one search scope, "where" with "and" of comparisons, "or" only inside
// parentheses, lower(field), and "sort by datetime desc". Anything else is refused.
import { basename } from "node:path";
import { LEVELS, TENANT_ID, TenantRequiredError, levelRank, type LogQuery, type LogRecord, type LogSource } from "./types.js";
import { readLogFile } from "./jsonl.js";

export const SCOPE = "triage/app-logs"; // stands in for "<compartment OCID>/<log group OCID>/<log OCID>"
const FIELDS = ["tenant_id", "service", "level", "status", "errorCode", "requestId"] as const; // the only fields a query may name
type Field = (typeof FIELDS)[number];

export class LqlError extends Error {}

// A string literal: single quotes, with a single quote inside written twice
export const quote = (v: string) => `'${v.replace(/'/g, "''")}'`;

export function toLql(q: LogQuery): string {
  const where = [`data.tenant_id = ${quote(q.tenantId)}`];
  if (q.service) where.push(`data.service = ${quote(q.service.toLowerCase())}`);
  if (q.level) where.push(`data.level = ${quote(q.level)}`);
  if (q.minLevel) {
    const levels = LEVELS.filter((l) => levelRank(l) >= levelRank(q.minLevel!));
    where.push(levels.length === 1 ? `data.level = ${quote(levels[0])}` : `(${levels.map((l) => `data.level = ${quote(l)}`).join(" or ")})`);
  }
  if (q.status !== undefined) where.push(`data.status = ${Number(q.status)}`);
  if (q.errorCode) where.push(`lower(data.errorCode) = ${quote(q.errorCode.toLowerCase())}`);
  if (q.requestId) where.push(`data.requestId = ${quote(q.requestId)}`);
  return `search "${SCOPE}" | where ${where.join(" and ")} | sort by datetime desc`;
}

// ── parser ─────────────────────────────────────────────────────
type Token = { t: "str" | "num" | "word" | "sym"; v: string };

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'") { // '' inside a literal is one quote
      let v = "";
      i++;
      for (;;) {
        if (i >= src.length) throw new LqlError("unterminated string literal");
        if (src[i] === "'" && src[i + 1] === "'") { v += "'"; i += 2; continue; }
        if (src[i] === "'") { i++; break; }
        v += src[i++];
      }
      out.push({ t: "str", v });
      continue;
    }
    if (c === '"') {
      const end = src.indexOf('"', i + 1);
      if (end < 0) throw new LqlError("unterminated scope");
      out.push({ t: "str", v: src.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    const num = /^\d+/.exec(src.slice(i));
    if (num) { out.push({ t: "num", v: num[0] }); i += num[0].length; continue; }
    const word = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(src.slice(i));
    if (word) { out.push({ t: "word", v: word[0] }); i += word[0].length; continue; }
    if ("|=()".includes(c)) { out.push({ t: "sym", v: c }); i++; continue; }
    throw new LqlError(`unexpected character "${c}"`);
  }
  return out;
}

interface Cmp { field: Field; lower: boolean; value: string | number }
export interface ParsedLql { scope: string; where: Cmp[][]; sortDesc: boolean } // where: and of (or of comparisons)

export function parseLql(src: string): ParsedLql {
  const tok = tokenize(src);
  let p = 0;
  const peek = () => tok[p];
  const take = (t: Token["t"], v?: string) => {
    const x = tok[p];
    if (!x || x.t !== t || (v !== undefined && x.v.toLowerCase() !== v)) throw new LqlError(`expected ${v ?? t} at token ${p + 1}${x ? ` ("${x.v}")` : " (end)"}`);
    p++;
    return x;
  };
  const field = (name: string): Field => {
    const f = name.replace(/^data\./, "");
    if (!name.startsWith("data.") || !(FIELDS as readonly string[]).includes(f)) throw new LqlError(`unknown field "${name}"`);
    return f as Field;
  };
  const cmp = (): Cmp => {
    let lower = false;
    let name: string;
    if (peek()?.t === "word" && peek().v.toLowerCase() === "lower") {
      take("word", "lower"); take("sym", "("); name = take("word").v; take("sym", ")"); lower = true;
    } else {
      name = take("word").v;
    }
    take("sym", "=");
    const lit = peek();
    if (lit?.t === "str") { p++; return { field: field(name), lower, value: lit.v }; }
    if (lit?.t === "num") { p++; return { field: field(name), lower, value: Number(lit.v) }; }
    throw new LqlError(`expected a literal after "${name} ="`);
  };
  const clause = (): Cmp[] => {
    if (peek()?.t === "sym" && peek().v === "(") {
      take("sym", "(");
      const any = [cmp()];
      while (peek()?.t === "word" && peek().v.toLowerCase() === "or") { p++; any.push(cmp()); }
      take("sym", ")");
      return any;
    }
    return [cmp()];
  };

  take("word", "search");
  const scope = take("str").v;
  const where: Cmp[][] = [];
  let sortDesc = false;
  while (p < tok.length) {
    take("sym", "|");
    const stage = take("word").v.toLowerCase();
    if (stage === "where") {
      where.push(clause());
      while (peek()?.t === "word" && peek().v.toLowerCase() === "and") { p++; where.push(clause()); }
    } else if (stage === "sort") {
      take("word", "by"); take("word", "datetime"); take("word", "desc");
      sortDesc = true;
    } else {
      throw new LqlError(`unsupported stage "${stage}"`);
    }
  }
  return { scope, where, sortDesc };
}

// ── the mock backend ───────────────────────────────────────────
export class OciLqlMockSource implements LogSource {
  readonly name = "oci-logging-mock";
  readonly description: string;
  readonly queryLanguage = "OCI Logging query language (LQL-style, mock)";
  private records: LogRecord[];

  constructor(path: string) {
    this.description = `OCI Logging mock over ${basename(path)}, scope "${SCOPE}"`;
    this.records = readLogFile(path);
  }

  explain(q: LogQuery): string {
    return toLql(q);
  }

  // Runs an LQL string with a time window. A query must name exactly one tenant with a plain top-level
  // comparison: a tenant inside an "or" (or no tenant at all) is refused, like a missing tenantId.
  run(lql: string, timeStart?: Date, timeEnd?: Date): LogRecord[] {
    const parsed = parseLql(lql);
    if (parsed.scope !== SCOPE) throw new LqlError(`unknown search scope "${parsed.scope}"`);
    const tenants = parsed.where.filter((any) => any.length === 1 && any[0].field === "tenant_id" && !any[0].lower).map((any) => any[0].value);
    const nested = parsed.where.some((any) => any.length > 1 && any.some((c) => c.field === "tenant_id"));
    if (tenants.length !== 1 || nested || typeof tenants[0] !== "string" || !TENANT_ID.test(tenants[0])) throw new TenantRequiredError();
    const from = timeStart?.getTime() ?? -Infinity;
    const to = timeEnd?.getTime() ?? Infinity;
    const hit = (r: LogRecord, c: Cmp) => {
      const v = r[c.field];
      if (v === undefined) return false;
      return c.lower ? String(v).toLowerCase() === String(c.value) : v === c.value;
    };
    const rows = this.records.filter((r) => {
      const t = Date.parse(r.timestamp);
      return t >= from && t <= to && parsed.where.every((any) => any.some((c) => hit(r, c)));
    });
    // second isolation check, as in the other adapters
    const tenant = tenants[0];
    const own = rows.filter((r) => r.tenant_id === tenant);
    if (parsed.sortDesc) own.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    return own;
  }

  async query(q: LogQuery): Promise<LogRecord[]> {
    if (!q?.tenantId || !TENANT_ID.test(q.tenantId)) throw new TenantRequiredError(); // isolation guard
    return this.run(toLql(q), q.from, q.to);
  }

  async stats() {
    const times = this.records.map((r) => r.timestamp).sort();
    return { records: this.records.length, tenants: [...new Set(this.records.map((r) => r.tenant_id))].sort(), oldest: times[0], newest: times[times.length - 1] };
  }
}
