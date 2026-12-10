// Log source abstraction. Phase 1 ships a JSONL adapter; an Elasticsearch adapter (and an OCI Logging
// mock) will implement the same interface later, so tools do not change when the backend does.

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
}

export interface LogSource {
  readonly name: string; // e.g. "jsonl"
  readonly description: string;
  query(q: LogQuery): Promise<LogRecord[]>; // records of q.tenantId only, newest first
  stats(): Promise<{ records: number; tenants: string[]; oldest?: string; newest?: string }>;
}

export class TenantRequiredError extends Error {
  constructor() {
    super("Every log query must be scoped to exactly one tenant_id.");
  }
}

export const levelRank = (l: Level) => LEVELS.indexOf(l);
