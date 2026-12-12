// Append-only JSONL files: the mock outbox (what was "sent") and the audit log (what was attempted).
// Rate limits are counted from the outbox, so they survive restarts and hold across processes.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface SentRecord {
  messageId: string;
  sentAt: string; // ISO 8601
  tenantId: string;
  to: string;
  subject: string;
  body: string;
  templateId: string;
  jiraKey?: string; // absent for templates that answer a question rather than an incident
  dedupeKey: string; // tenant + recipient + template + incident or topic (+ status), used for duplicate warnings
  draftId: string;
}

export class JsonlFile<T> {
  constructor(readonly path: string) {}

  append(record: T): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, JSON.stringify(record) + "\n");
  }

  all(): T[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as T);
  }
}

export class Outbox extends JsonlFile<SentRecord> {
  since(cutoff: Date): SentRecord[] {
    return this.all().filter((r) => new Date(r.sentAt) >= cutoff);
  }
}
