// Draft-then-confirm sending. A draft is rendered and validated once, shown to a human, and can be sent
// at most once within 10 minutes. Sending goes to the mock outbox; every attempt is audited.
import { randomBytes } from "node:crypto";
import { currentCaller } from "./shared/observability.js";
import { Directory, DirectoryError } from "./directory.js";
import { JsonlFile, Outbox, type SentRecord } from "./outbox.js";
import { maskText } from "./shared/pii.js";
import { TemplateError, compose, findTemplate, type Value } from "./templates.js";

export const DRAFT_TTL_MS = 10 * 60_000;
export const PER_RECIPIENT_LIMIT = { count: 3, windowMs: 60 * 60_000 };
export const PER_TENANT_LIMIT = { count: 10, windowMs: 60 * 60_000 };
export const DUPLICATE_WINDOW_MS = 24 * 60 * 60_000;

export class EmailError extends Error {}

export interface Draft {
  draftId: string;
  tenantId: string;
  tier: string;
  to: string;
  recipientName: string;
  templateId: string;
  jiraKey?: string; // absent for question-answered
  dedupeKey: string;
  subject: string;
  body: string;
  createdAt: string;
  expiresAt: string;
}

// Audit lines keep the recipient's domain only, and every free-text field is masked
export interface AuditRecord {
  caller?: string; // who made the call: API key name, or "stdio"
  at: string;
  event: "draft" | "send" | "discarded" | "rejected";
  stage: "draft" | "send";
  tenantId?: string;
  templateId?: string;
  jiraKey?: string;
  toDomain?: string;
  draftId?: string;
  messageId?: string;
  reason?: string;
}

export interface DraftInput {
  tenantId: string;
  to: string;
  templateId: string;
  variables: Record<string, Value>;
}

const id = (prefix: string) => `${prefix}-${randomBytes(4).toString("hex").toUpperCase()}`;
const domainOf = (email: string) => email.split("@")[1]?.toLowerCase();

export class Mailer {
  private drafts = new Map<string, Draft>();

  constructor(
    readonly directory: Directory,
    readonly outbox: Outbox,
    private audit: JsonlFile<AuditRecord>,
    private now: () => Date = () => new Date()
  ) {}

  private log(r: Omit<AuditRecord, "at">) {
    // caller = the API key name over HTTP, "stdio" locally; never a value the model supplied
    this.audit.append({ at: this.now().toISOString(), caller: currentCaller(), ...r, reason: r.reason ? maskText(r.reason) : undefined });
  }

  createDraft(input: DraftInput): Draft & { warnings: string[] } {
    const base = { stage: "draft" as const, tenantId: input.tenantId, templateId: input.templateId, toDomain: domainOf(input.to) };
    try {
      const tenant = this.directory.tenant(input.tenantId);
      const contact = this.directory.recipient(tenant.id, input.to);
      const template = findTemplate(input.templateId);
      if (!template) throw new EmailError(`Unknown template ${input.templateId}. Call list_templates for the available IDs.`);

      const now = this.now();
      const r = compose(template, input.variables, { tier: tenant.tier, recipientName: contact.name, now });
      // Incident templates are keyed by Jira issue; the question template by its topic
      const jiraKey = r.values.jiraKey !== undefined ? String(r.values.jiraKey) : undefined;
      const subjectRef = jiraKey ?? `topic:${String(r.values.topic ?? "").toLowerCase()}`;
      const status = r.values.status ? `/${r.values.status}` : "";
      const dedupeKey = `${tenant.id}/${contact.email.toLowerCase()}/${template.id}/${subjectRef}${status}`;

      const draft: Draft = {
        draftId: id("DFT"),
        tenantId: tenant.id,
        tier: tenant.tier,
        to: contact.email,
        recipientName: contact.name,
        templateId: template.id,
        jiraKey,
        dedupeKey,
        subject: r.subject,
        body: r.body,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + DRAFT_TTL_MS).toISOString(),
      };
      this.drafts.set(draft.draftId, draft);

      const warnings: string[] = [];
      const prior = this.outbox.since(new Date(now.getTime() - DUPLICATE_WINDOW_MS)).filter((s) => s.dedupeKey === dedupeKey);
      if (prior.length) {
        const last = prior[prior.length - 1];
        warnings.push(`The same ${template.id} email ${jiraKey ? `for ${jiraKey}` : "on this topic"} was already sent to this recipient at ${last.sentAt} (${last.messageId}). Confirm a resend is intended.`);
      }
      this.log({ ...base, event: "draft", tenantId: tenant.id, templateId: template.id, jiraKey, draftId: draft.draftId });
      return { ...draft, warnings };
    } catch (err) {
      if (err instanceof TemplateError || err instanceof DirectoryError || err instanceof EmailError) {
        this.log({ ...base, event: "rejected", reason: err.message });
        throw new EmailError(err.message);
      }
      throw err;
    }
  }

  getDraft(draftId: string): Draft | undefined {
    const d = this.drafts.get(draftId.trim().toUpperCase());
    if (d && new Date(d.expiresAt) <= this.now()) {
      this.drafts.delete(d.draftId);
      return undefined;
    }
    return d;
  }

  // Drops a draft the user declined. Idempotent: an unknown or expired draft is reported, not an error.
  discard(draftId: string): { draftId: string; discarded: boolean } {
    const key = draftId.trim().toUpperCase();
    const d = this.getDraft(key);
    if (d) this.drafts.delete(key);
    this.log({ stage: "send", event: "discarded", draftId: key, tenantId: d?.tenantId, jiraKey: d?.jiraKey });
    return { draftId: key, discarded: Boolean(d) };
  }

  // Returns a reason when a limit is reached, counting from the outbox
  private rateLimit(d: Draft, now: Date): string | undefined {
    const check = (limit: typeof PER_RECIPIENT_LIMIT, match: (r: SentRecord) => boolean, label: string) => {
      const hits = this.outbox.since(new Date(now.getTime() - limit.windowMs)).filter(match);
      if (hits.length < limit.count) return undefined;
      const retryMin = Math.ceil((new Date(hits[0].sentAt).getTime() + limit.windowMs - now.getTime()) / 60_000);
      return `Rate limit reached: ${label} (${limit.count} emails per hour). Retry in ${retryMin} minute(s). The draft is kept until it expires.`;
    };
    return (
      check(PER_RECIPIENT_LIMIT, (r) => r.to.toLowerCase() === d.to.toLowerCase(), "this recipient") ??
      check(PER_TENANT_LIMIT, (r) => r.tenantId === d.tenantId, `tenant ${d.tenantId}`)
    );
  }

  send(draftId: string): SentRecord {
    const key = draftId.trim().toUpperCase();
    const d = this.getDraft(key);
    if (!d) {
      const reason = `Draft ${key} not found or expired. Drafts expire after 10 minutes and can be sent only once; create a new draft.`;
      this.log({ stage: "send", event: "rejected", draftId: key, reason });
      throw new EmailError(reason);
    }
    const now = this.now();
    const limited = this.rateLimit(d, now);
    if (limited) {
      this.log({ stage: "send", event: "rejected", draftId: key, tenantId: d.tenantId, jiraKey: d.jiraKey, toDomain: domainOf(d.to), reason: limited });
      throw new EmailError(limited);
    }
    const record: SentRecord = {
      messageId: id("MSG"),
      sentAt: now.toISOString(),
      tenantId: d.tenantId,
      to: d.to,
      subject: d.subject,
      body: d.body,
      templateId: d.templateId,
      jiraKey: d.jiraKey,
      dedupeKey: d.dedupeKey,
      draftId: d.draftId,
    };
    this.outbox.append(record);
    this.drafts.delete(d.draftId); // single use
    this.log({ stage: "send", event: "send", tenantId: d.tenantId, templateId: d.templateId, jiraKey: d.jiraKey, toDomain: domainOf(d.to), draftId: d.draftId, messageId: record.messageId });
    return record;
  }
}
