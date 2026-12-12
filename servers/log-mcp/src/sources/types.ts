// Log source abstraction. The JSONL, Elasticsearch and OCI Logging (mock) adapters implement the same interface,
// so tools do not change when the backend does.

export const LEVELS = ["debug", "info", "warn", "error"] as const;
export type Level = (typeof LEVELS)[number];
export const TENANT_ID = /^tenant-[a-z0-9]+$/;

// One application log line, as stored. PII may be present here; it is masked before leaving the server.
export interface LogRecord {
  timestamp: string; // ISO 8601, UTC
  tenant_id: string; // e.g. "tenant-a"
  service: string; // e.g. "webhooks", "payments-api"
  level: Level;
  message: string;
  requestId?: string;
  method?: string;
  route?: string;
  status?: number; // HTTP status
  errorCode?: string; // e.g. "502", "ERR-429", matches docs-mcp errorCodes
  latencyMs?: number;
  upstream?: string; // upstream host or URL
  userEmail?: string; // PII
  clientIp?: string; // PII
  stackTrace?: string; // Java-style trace for failures the platform's own code threw; masked like any text
}

// tenantId is required by the type and checked again at runtime by every adapter
export interface LogQuery {
  tenantId: string;
  from?: Date;
  to?: Date;
  service?: string;
  level?: Level;
  minLevel?: Level;
  status?: number;
  errorCode?: string;
  requestId?: string; // one request's records, across services
}

// Request IDs are matched exactly; this shape keeps them out of any query syntax
export const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

export interface LogSource {
  readonly name: string; // e.g. "jsonl", "elasticsearch", "oci-logging-mock"
  readonly description: string;
  readonly queryLanguage?: string; // e.g. "Elasticsearch query DSL", "OCI Logging query language (LQL)"
  explain?(q: LogQuery): string; // the backend's own query for q, as it would be sent (for the response and the audit)
  query(q: LogQuery): Promise<LogRecord[]>; // records of q.tenantId only, newest first
  stats(): Promise<{ records: number; tenants: string[]; oldest?: string; newest?: string }>;
}

export class TenantRequiredError extends Error {
  constructor() {
    super("Every log query must be scoped to exactly one tenant_id.");
  }
}

// The source cannot be reached or refused the request (down, bad credentials, missing index).
// The message is shown to the model, so it names the fix and never includes a credential.
export class LogSourceUnavailableError extends Error {}

// Shape check applied to every record an adapter reads, whatever the backend
export function isLogRecord(v: unknown): v is LogRecord {
  const r = v as LogRecord;
  return !!r && typeof r.timestamp === "string" && !Number.isNaN(Date.parse(r.timestamp))
    && typeof r.tenant_id === "string" && TENANT_ID.test(r.tenant_id)
    && typeof r.service === "string" && typeof r.message === "string"
    && (LEVELS as readonly string[]).includes(r.level);
}

export const levelRank = (l: Level) => LEVELS.indexOf(l);
