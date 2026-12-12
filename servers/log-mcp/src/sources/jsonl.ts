import { basename } from "node:path";
// JSONL log source: one JSON log record per line, loaded once at startup.
// Tenant isolation is enforced here, inside the adapter, so no caller can read across tenants.
import { readFileSync } from "node:fs";
import { TENANT_ID, TenantRequiredError, isLogRecord, levelRank, type LogQuery, type LogRecord, type LogSource } from "./types.js";

import { logger } from "../runtime.js";

const warn = (msg: string) => logger.warn("log_source_warning", { detail: msg });

// Every valid record in a JSONL file; malformed lines are skipped and counted in one warning
export function readLogFile(path: string): LogRecord[] {
  const out: LogRecord[] = [];
  let skipped = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let rec: unknown;
    try { rec = JSON.parse(line); } catch { skipped++; continue; }
    if (isLogRecord(rec)) out.push(rec); else skipped++;
  }
  if (skipped) warn(`skipped ${skipped} malformed log lines in ${basename(path)}`);
  return out;
}

export class JsonlLogSource implements LogSource {
  readonly name = "jsonl";
  readonly description: string;
  private byTenant = new Map<string, LogRecord[]>(); // each tenant's records, newest first

  constructor(path: string) {
    this.description = `Local JSONL file (${basename(path)})`; // file name only: the absolute path would expose the local user name
    for (const rec of readLogFile(path)) {
      const list = this.byTenant.get(rec.tenant_id) ?? [];
      list.push(rec);
      this.byTenant.set(rec.tenant_id, list);
    }
    for (const list of this.byTenant.values()) list.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  async query(q: LogQuery): Promise<LogRecord[]> {
    if (!q?.tenantId || !TENANT_ID.test(q.tenantId)) throw new TenantRequiredError(); // isolation guard
    const from = q.from?.getTime() ?? -Infinity;
    const to = q.to?.getTime() ?? Infinity;
    const service = q.service?.toLowerCase();
    return (this.byTenant.get(q.tenantId) ?? []).filter((r) => {
      const t = Date.parse(r.timestamp);
      return t >= from && t <= to
        && (!service || r.service === service)
        && (!q.level || r.level === q.level)
        && (!q.minLevel || levelRank(r.level) >= levelRank(q.minLevel))
        && (q.status === undefined || r.status === q.status)
        && (!q.errorCode || r.errorCode?.toLowerCase() === q.errorCode.toLowerCase())
        && (!q.requestId || r.requestId === q.requestId);
    });
  }

  async stats() {
    const all = [...this.byTenant.values()].flat();
    const times = all.map((r) => r.timestamp).sort();
    return { records: all.length, tenants: [...this.byTenant.keys()].sort(), oldest: times[0], newest: times[times.length - 1] };
  }
}
