// MCP tools and the email://templates resource. Customer email is template-only and two-step:
// draft_email renders and validates, a human approves, then send_email delivers to the mock outbox.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { EmailError, Mailer } from "./mailer.js";
import { TEMPLATES, describeTemplates } from "./templates.js";

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
const log = (msg: string) => process.stderr.write(`[email-mcp] ${msg}\n`);

function guarded<T>(fn: () => T) {
  try {
    return ok(fn());
  } catch (err) {
    if (err instanceof EmailError) return fail(err.message);
    log(`unexpected error: ${(err as Error).stack ?? err}`);
    return fail("Unexpected error in the email server. See the server log for details.");
  }
}

const CONTENT_RULES =
  "Use only facts confirmed during triage. Never copy raw log lines, request IDs, IPs, tokens or masked placeholders such as [EMAIL]; values containing PII are rejected.";

export function registerTools(server: McpServer, mailer: Mailer): void {
  // ── list_templates ────────────────────────────────────────────
  server.registerTool(
    "list_templates",
    {
      description: "List the customer incident email templates, when to use each, and their typed variables. Values marked derivedByServer are computed from tenant tier and inputs and cannot be supplied.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {},
    },
    async () => guarded(() => ({ templates: describeTemplates() }))
  );

  // ── draft_email ───────────────────────────────────────────────
  server.registerTool(
    "draft_email",
    {
      description:
        `Render a customer incident email from a template and keep it as a draft for 10 minutes. Nothing is sent. ` +
        `The recipient must be a listed contact of the same tenant as the incident. Variables are typed (see list_templates); all problems are reported at once. ` +
        `${CONTENT_RULES} After drafting, show the recipient, subject, body and any warnings to the user and wait for explicit approval before calling send_email.`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        tenantId: z.string().trim().toLowerCase().regex(/^tenant-[a-z0-9]+$/, "Tenant IDs look like tenant-a").describe("Tenant the incident belongs to, e.g. tenant-a"),
        to: z.email().describe("Recipient; must be a listed contact of the tenant"),
        templateId: z.enum(TEMPLATES.map((t) => t.id) as [string, ...string[]]).describe("Template ID from list_templates"),
        // Values are advertised as strings only: a ["string","number"] type array is legal JSON Schema but some
        // clients accept a single type only. Numbers sent anyway are converted to strings; the template's own
        // types (integer, date, enum) are then checked in compose().
        variables: z
          .record(z.string(), z.preprocess((v) => (typeof v === "number" ? String(v) : v), z.string()))
          .describe("Template variables by name, all as strings, e.g. {\"jiraKey\": \"INC-7\", \"nextUpdateHours\": \"4\"}"),
      },
    },
    async (input) =>
      guarded(() => {
        const d = mailer.createDraft(input);
        return {
          draftId: d.draftId,
          expiresAt: d.expiresAt,
          tenantId: d.tenantId,
          tier: d.tier,
          to: `${d.recipientName} <${d.to}>`,
          subject: d.subject,
          body: d.body,
          warnings: d.warnings,
          next: "Show this draft to the user. Call send_email with confirmSend: true only after they explicitly approve it.",
        };
      })
  );

  // ── send_email ────────────────────────────────────────────────
  server.registerTool(
    "send_email",
    {
      description:
        "Send a draft created by draft_email. Requires confirmSend: true, which means the user explicitly approved this exact draft in the conversation. " +
        "Each draft can be sent once. Limits: 3 emails per recipient and 10 per tenant per hour. Delivery is simulated (written to the mock outbox).",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        draftId: z.string().trim().regex(/^DFT-[0-9A-Fa-f]{8}$/, "Draft IDs look like DFT-1A2B3C4D").describe("Draft ID returned by draft_email"),
        confirmSend: z.boolean().describe("true only after the user approved this draft; false cancels"),
      },
    },
    async ({ draftId, confirmSend }) =>
      guarded(() => {
        if (!confirmSend) {
          mailer.cancel(draftId);
          return { status: "not sent", draftId, note: "Send cancelled. The draft stays available until it expires." };
        }
        const r = mailer.send(draftId);
        return { status: "sent (mock delivery)", messageId: r.messageId, sentAt: r.sentAt, to: r.to, subject: r.subject, jiraKey: r.jiraKey };
      })
  );

  // ── email://templates ─────────────────────────────────────────
  server.registerResource(
    "templates",
    "email://templates",
    { title: "Customer email templates", description: "Template IDs, usage notes and typed variables", mimeType: "application/json" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ templates: describeTemplates() }, null, 2) }] })
  );
}
