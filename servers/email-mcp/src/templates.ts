// Customer-facing email templates: four for incidents (with a Jira key) and one for questions that are not incidents. Every variable has a type, so a value such as "4 hours" for a
// field that expects a number is rejected instead of rendering as "within 4 hours hours". Some values
// (the SLA promise, labels, formatted dates) are derived by the server and cannot be supplied.
import { maskText, type Redactions } from "./shared/pii.js";
import { FIRST_RESPONSE_MINUTES, IMPACTS, formatDuration, type Impact, type Tier } from "./sla.js";

export type VarType =
  | { type: "issueKey" } // Jira key such as INC-7
  | { type: "text"; maxLength: number } // one or more plain sentences
  | { type: "enum"; options: readonly string[] }
  | { type: "integer"; min: number; max: number }
  | { type: "date"; notInFuture?: boolean }; // YYYY-MM-DD, year required

export type VarSpec = VarType & { description: string };

export interface Template {
  id: string;
  useWhen: string;
  subject: string;
  body: string;
  variables: Record<string, VarSpec>;
  derived: Record<string, string>; // placeholder -> how the server computes it (documentation only)
}

const STATUSES = ["investigating", "identified", "monitoring"] as const;
const STATUS_LABELS: Record<(typeof STATUSES)[number], string> = {
  investigating: "Investigating",
  identified: "Cause identified, fix in progress",
  monitoring: "Fix deployed, monitoring",
};
const IMPACT_LABELS: Record<Impact, string> = { outage: "Outage", degraded: "Degraded service", minor: "Minor" };

const jiraKey: VarSpec = { type: "issueKey", description: "Jira incident key, e.g. INC-7" };
const SIGNATURE = "Best regards,\nPlatform Support Team";
// The greeting uses the recipient's first name from the contact list, so the model never types (or misspells) it
const CONTACT = "recipient's first name from the tenant's contact list";
const NO_NEXT_UPDATE = "do not repeat the next-update time, the template adds it";

export const TEMPLATES: Template[] = [
  {
    id: "incident-acknowledged",
    useWhen: "First reply after triage starts. The next-update promise comes from the tenant's tier and the impact.",
    subject: "[{{jiraKey}}] We are investigating your reported issue",
    body:
      "Hi {{contactName}},\n\nWe have received your report and are investigating it under incident {{jiraKey}}.\n\n" +
      "What we are seeing: {{summary}}\nImpact level: {{impactLabel}}\n\n" +
      `We will send the next update within {{nextUpdate}}.\n\n${SIGNATURE}`,
    variables: {
      jiraKey,
      summary: { type: "text", maxLength: 300, description: `One or two plain sentences on the symptom, no log lines or IDs; ${NO_NEXT_UPDATE}` },
      impact: { type: "enum", options: IMPACTS, description: "outage, degraded or minor (same scale as the Jira SLA policy)" },
    },
    derived: { contactName: CONTACT, impactLabel: "label for impact", nextUpdate: "first-response target for the tenant's tier x impact" },
  },
  {
    id: "incident-update",
    useWhen: "Progress update while the incident is open.",
    subject: "[{{jiraKey}}] Update: {{statusLabel}}",
    body:
      "Hi {{contactName}},\n\nHere is the latest on incident {{jiraKey}}.\n\nStatus: {{statusLabel}}\n{{update}}\n\n" +
      `We will send the next update within {{nextUpdate}}.\n\n${SIGNATURE}`,
    variables: {
      jiraKey,
      status: { type: "enum", options: STATUSES, description: "investigating, identified or monitoring" },
      update: { type: "text", maxLength: 600, description: `What changed since the last update, in plain sentences; ${NO_NEXT_UPDATE}` },
      nextUpdateHours: { type: "integer", min: 1, max: 72, description: "Hours until the next update, a whole number such as 4" },
    },
    derived: { contactName: CONTACT, statusLabel: "label for status", nextUpdate: "nextUpdateHours as '1 hour' / 'N hours'" },
  },
  {
    id: "incident-resolved",
    useWhen: "The platform-side fix is confirmed.",
    subject: "[{{jiraKey}}] Resolved",
    body:
      "Hi {{contactName}},\n\nIncident {{jiraKey}} was resolved on {{resolvedOn}}.\n\n" +
      "Root cause: {{rootCause}}\nWhat we are changing to prevent it: {{prevention}}\n\n" +
      `If you still see the problem, reply to this email and mention {{jiraKey}}.\n\n${SIGNATURE}`,
    variables: {
      jiraKey,
      resolvedDate: { type: "date", notInFuture: true, description: "Date the fix was confirmed, YYYY-MM-DD (not in the future)" },
      rootCause: { type: "text", maxLength: 400, description: "Customer-safe root cause, no internal hostnames or IDs" },
      prevention: { type: "text", maxLength: 400, description: "Follow-up actions on the platform side" },
    },
    derived: { contactName: CONTACT, resolvedOn: "resolvedDate formatted as 'December 10, 2026'" },
  },
  {
    id: "client-action-required",
    useWhen: "Triage classified the failure as client-side (expired certificate, wrong URL, bad signature secret).",
    subject: "[{{jiraKey}}] Action needed on your side",
    body:
      "Hi {{contactName}},\n\nWe investigated incident {{jiraKey}}. Our checks point to your configuration rather than to our platform.\n\n" +
      "What we found: {{finding}}\nWhat to do: {{action}}\n\n" +
      `Once the change is in place, reply to this email and we will confirm from our side.\n\n${SIGNATURE}`,
    variables: {
      jiraKey,
      finding: { type: "text", maxLength: 400, description: "What the logs show, in plain sentences" },
      action: { type: "text", maxLength: 400, description: "The concrete change the customer should make" },
    },
    derived: { contactName: CONTACT },
  },
  {
    // No Jira key: answers to usage questions should not need an incident filed first
    id: "question-answered",
    useWhen: "Answer to a customer question that is not an incident (limits, how-to, configuration). No Jira issue is needed.",
    subject: "Re: {{topic}}",
    body:
      "Hi {{contactName}},\n\nThank you for your question about {{topic}}.\n\n{{answer}}\n\n" +
      `If this does not resolve it, reply to this email and we will look into it further.\n\n${SIGNATURE}`,
    variables: {
      topic: { type: "text", maxLength: 80, description: "Short subject of the question, e.g. 'API rate limits'" },
      answer: { type: "text", maxLength: 1200, description: "The answer in plain sentences, taken from the docs; no log lines or IDs" },
    },
    derived: { contactName: CONTACT },
  },
];

export function findTemplate(id: string): Template | undefined {
  return TEMPLATES.find((t) => t.id === id.trim().toLowerCase());
}

// ── validation ───────────────────────────────────────────────────
const ISSUE_KEY = /^[A-Z][A-Z0-9]+-\d+$/;
const PLACEHOLDER = /\[(EMAIL|IP|PHONE|TOKEN|API_KEY|CARD)\]/;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/; // allows \n (\u000a) only
const PII_WORDS: Record<string, string> = { email: "an email address", ip: "an IP address", phone: "a phone number", token: "a token", apiKey: "an API key", card: "a card number" };

export type Value = string | number;

// Returns the normalized value or an error message. Messages never echo the value, so they are safe to log.
function check(name: string, spec: VarSpec, raw: Value, today: string): { value: Value } | { error: string } {
  const s = String(raw).trim();
  switch (spec.type) {
    case "issueKey": {
      const v = s.toUpperCase();
      return ISSUE_KEY.test(v) ? { value: v } : { error: `${name} must be a Jira key such as INC-7` };
    }
    case "enum": {
      const v = s.toLowerCase();
      return spec.options.includes(v) ? { value: v } : { error: `${name} must be one of: ${spec.options.join(", ")}` };
    }
    case "integer": {
      const n = typeof raw === "number" ? raw : /^\d+$/.test(s) ? Number(s) : NaN;
      if (!Number.isInteger(n)) return { error: `${name} must be a whole number (e.g. 4), not text such as "4 hours"` };
      if (n < spec.min || n > spec.max) return { error: `${name} must be between ${spec.min} and ${spec.max}` };
      return { value: n };
    }
    case "date": {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
      const d = m ? new Date(`${s}T00:00:00Z`) : null;
      if (!m || !d || isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
        return { error: `${name} must be a date with the year, YYYY-MM-DD (e.g. 2026-12-10)` };
      }
      if (spec.notInFuture && s > today) return { error: `${name} cannot be in the future` };
      return { value: s };
    }
    case "text": {
      if (typeof raw !== "string" || s.length === 0) return { error: `${name} is empty` };
      if (s.length > spec.maxLength) return { error: `${name} is longer than ${spec.maxLength} characters` };
      if (CONTROL.test(s)) return { error: `${name} contains control characters` };
      const ph = PLACEHOLDER.exec(s);
      if (ph) return { error: `${name} contains the masked placeholder ${ph[0]} copied from the logs; describe it in plain words instead` };
      const found: Redactions = {};
      maskText(s, found);
      const kinds = Object.keys(found).map((k) => PII_WORDS[k] ?? k);
      if (kinds.length) return { error: `${name} contains ${kinds.join(" and ")}; customer emails must not include PII or secrets` };
      return { value: s };
    }
  }
}

// "Priya Shah" -> "Priya"; a single-word name is used as listed
export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

export interface Rendered {
  subject: string;
  body: string;
  values: Record<string, Value>; // normalized inputs
}

export class TemplateError extends Error {}

// Validates every variable (all problems reported at once), derives the server-owned values, then renders
// in a single pass: a "{{...}}" inside a value is printed as-is, never substituted again.
export function compose(t: Template, input: Record<string, Value>, ctx: { tier: Tier; recipientName: string; now: Date }): Rendered {
  const today = ctx.now.toISOString().slice(0, 10);
  const errors: string[] = [];
  const values: Record<string, Value> = {};

  const unknown = Object.keys(input).filter((k) => !(k in t.variables));
  const derivedOnly = unknown.filter((k) => k in t.derived);
  const typos = unknown.filter((k) => !(k in t.derived));
  if (derivedOnly.length) errors.push(`${derivedOnly.join(", ")} cannot be supplied; the server fills it in (${derivedOnly.map((k) => t.derived[k]).join("; ")})`);
  if (typos.length) errors.push(`unknown variable(s): ${typos.join(", ")} (expected: ${Object.keys(t.variables).join(", ")})`);
  for (const [name, spec] of Object.entries(t.variables)) {
    const raw = input[name];
    if (raw === undefined || String(raw).trim() === "") { errors.push(`${name} is required (${spec.description})`); continue; }
    const r = check(name, spec, raw, today);
    if ("error" in r) errors.push(r.error);
    else values[name] = r.value;
  }
  if (errors.length) throw new TemplateError(`Draft rejected: ${errors.join("; ")}`);

  const derived: Record<string, string> = { contactName: firstName(ctx.recipientName) };
  if (values.impact) {
    const impact = values.impact as Impact;
    derived.impactLabel = IMPACT_LABELS[impact];
    derived.nextUpdate = formatDuration(FIRST_RESPONSE_MINUTES[ctx.tier][impact]);
  }
  if (values.nextUpdateHours !== undefined) derived.nextUpdate = formatDuration(Number(values.nextUpdateHours) * 60);
  if (values.status) derived.statusLabel = STATUS_LABELS[values.status as keyof typeof STATUS_LABELS];
  if (values.resolvedDate) {
    derived.resolvedOn = new Date(`${values.resolvedDate}T00:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
  }

  const all: Record<string, string> = { ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)])), ...derived };
  const fill = (text: string) =>
    text.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => {
      if (!(k in all)) throw new Error(`template ${t.id} has no value for {{${k}}}`); // a template bug, not user input
      return all[k];
    });
  return { subject: fill(t.subject), body: fill(t.body), values };
}

// Template listing for list_templates and the email://templates resource
export function describeTemplates() {
  return TEMPLATES.map((t) => ({
    id: t.id,
    useWhen: t.useWhen,
    subject: t.subject,
    variables: Object.fromEntries(
      Object.entries(t.variables).map(([k, v]) => {
        const { description, ...type } = v;
        return [k, { ...type, description }];
      })
    ),
    derivedByServer: t.derived,
  }));
}
