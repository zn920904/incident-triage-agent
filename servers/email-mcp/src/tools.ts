// MCP tools and the email://templates resource. Customer email is template-only and two-step:
// draft_email renders and validates, a human approves, then send_email delivers to the mock outbox.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { logger, runtime as defaultRuntime } from "./runtime.js";
import type { ToolRuntime } from "./shared/observability.js";
import { DirectoryError } from "./directory.js";
import { EmailError, Mailer } from "./mailer.js";
import { TEMPLATES, describeTemplates } from "./templates.js";

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

function guarded<T>(fn: () => T) {
  try {
    return ok(fn());
  } catch (err) {
    if (err instanceof EmailError || err instanceof DirectoryError) return fail(err.message);
    logger.error("unexpected_error", { error: (err as Error).message, stack: (err as Error).stack });
    return fail("Unexpected error in the email server. See the server log for details.");
  }
}

const CONTENT_RULES =
  "Use only facts confirmed during triage. Never copy raw log lines, request IDs, IPs, tokens or masked placeholders such as [EMAIL]; values containing PII are rejected.";

// runtime can be injected by tests; production uses the default (rate limits, structured logs, caller identity)
export function registerTools(server: McpServer, mailer: Mailer, runtime: ToolRuntime = defaultRuntime): void {
  const { logged } = runtime;
  // ── list_templates ────────────────────────────────────────────
  server.registerTool(
    "list_templates",
    {
      description: "List the customer email templates (four for incidents, one for questions that are not incidents), when to use each, and their typed variables. Values marked derivedByServer are computed from tenant tier and inputs and cannot be supplied.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: {},
    },
    logged("list_templates", async () => guarded(() => ({ templates: describeTemplates() })))
  );

  const tenantId = z.string().trim().toLowerCase().regex(/^tenant-[a-z0-9]+$/, "Tenant IDs look like tenant-a").describe("Tenant the email is for, e.g. tenant-a");

  // ── list_contacts ─────────────────────────────────────────────
  server.registerTool(
    "list_contacts",
    {
      description: "List a tenant's customer contacts: the people who may receive support emails for one tenant (name, email, role) and the tenant's support tier. Call this to find the recipient's address before draft_email; never guess an address.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: { tenantId },
    },
    logged("list_contacts", async ({ tenantId }) => guarded(() => mailer.directory.contacts(tenantId)))
  );

  // ── draft_email ───────────────────────────────────────────────
  server.registerTool(
    "draft_email",
    {
      description:
        `Render a customer email from a template and keep it as a draft for 10 minutes. Nothing is sent. ` +
        `The recipient must be a listed contact of the same tenant (see list_contacts); the greeting uses their first name from the list. Variables are typed (see list_templates); all problems are reported at once. ` +
        `${CONTENT_RULES} After drafting, show the recipient, subject, body and any warnings to the user and wait for explicit approval before calling send_email.`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        tenantId,
        to: z.email().describe("Recipient address from list_contacts for the same tenant"),
        templateId: z.enum(TEMPLATES.map((t) => t.id) as [string, ...string[]]).describe("Template ID from list_templates"),
        // Values are advertised as strings only: a ["string","number"] type array is legal JSON Schema but some
        // clients accept a single type only. Numbers sent anyway are converted to strings; the template's own
        // types (integer, date, enum) are then checked in compose().
        variables: z
          .record(z.string(), z.preprocess((v) => (typeof v === "number" ? String(v) : v), z.string()))
          .describe("Template variables by name, all as strings, e.g. {\"jiraKey\": \"INC-7\", \"nextUpdateHours\": \"4\"}"),
      },
    },
    logged("draft_email", async (input) =>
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
      }))
  );

  // ── send_email ────────────────────────────────────────────────
  server.registerTool(
    "send_email",
    {
      description:
        "Send a draft created by draft_email. Call it only after the user explicitly approved this exact draft in the conversation. " +
        "If the user declines, do not call this tool: call discard_draft (or do nothing; drafts expire after 10 minutes). " +
        "Each draft can be sent once. Limits: 3 emails per recipient and 10 per tenant per hour. Delivery is simulated (written to the mock outbox).",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        draftId: z.string().trim().regex(/^DFT-[0-9A-Fa-f]{8}$/, "Draft IDs look like DFT-1A2B3C4D").describe("Draft ID returned by draft_email"),
        confirmSend: z.boolean().describe("Must be true: the user approved this draft. Use discard_draft to cancel."),
      },
    },
    logged("send_email", async ({ draftId, confirmSend }) =>
      guarded(() => {
        if (!confirmSend) {
          throw new EmailError("Nothing was sent: confirmSend must be true. To cancel, call discard_draft instead (or do nothing; the draft expires).");
        }
        const r = mailer.send(draftId);
        return { status: "sent (mock delivery)", messageId: r.messageId, sentAt: r.sentAt, to: r.to, subject: r.subject, ...(r.jiraKey ? { jiraKey: r.jiraKey } : {}) };
      }))
  );

  // ── discard_draft ─────────────────────────────────────────────
  // Cancelling is a separate, non-destructive tool, so a user who says "don't send" is never shown a "Send email" approval prompt.
  server.registerTool(
    "discard_draft",
    {
      description: "Discard a draft the user declined or wants rewritten. Nothing is sent. Safe to call more than once.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        draftId: z.string().trim().regex(/^DFT-[0-9A-Fa-f]{8}$/, "Draft IDs look like DFT-1A2B3C4D").describe("Draft ID returned by draft_email"),
      },
    },
    logged("discard_draft", async ({ draftId }) =>
      guarded(() => {
        const r = mailer.discard(draftId);
        return { ...r, note: r.discarded ? "Draft discarded. Nothing was sent." : "No active draft with this ID (already sent, discarded or expired). Nothing was sent." };
      }))
  );

  // ── email://templates ─────────────────────────────────────────
  server.registerResource(
    "templates",
    "email://templates",
    { title: "Customer email templates", description: "Template IDs, usage notes and typed variables", mimeType: "application/json" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ templates: describeTemplates() }, null, 2) }] })
  );
}
