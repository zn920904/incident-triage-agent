// MCP tools: search_issues, get_issue, get_sla_targets, create_bug, add_comment.
// Inputs are validated with Zod; Jira failures become isError results with safe messages.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { JiraError, PRIORITIES, type JiraClient, type Priority } from "./jira/types.js";
import { IMPACTS, IMPACT_DEFINITIONS, SLA_POLICY, TIERS, priorityFor } from "./sla.js";

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
const log = (msg: string) => process.stderr.write(`[jira-mcp] ${msg}\n`);

// Expected Jira failures pass their message through; anything else is logged and reported generically
async function guarded<T>(fn: () => Promise<T>) {
  try {
    return ok(await fn());
  } catch (err) {
    if (err instanceof JiraError) return fail(err.message);
    log(`unexpected error: ${(err as Error).stack ?? err}`);
    return fail("Unexpected error while talking to Jira. See the server log for details.");
  }
}

export function registerTools(server: McpServer, jira: JiraClient, projectKey: string): void {
  const issueKey = z
    .string()
    .trim()
    .toUpperCase()
    .regex(new RegExp(`^${projectKey}-\\d+$`), `Issue keys look like ${projectKey}-4`)
    .describe(`Jira issue key in project ${projectKey}, e.g. ${projectKey}-4`);
  const label = z.string().regex(/^[A-Za-z0-9_.:-]{1,50}$/, "Labels cannot contain spaces");

  // ── search_issues ─────────────────────────────────────────────
  server.registerTool(
    "search_issues",
    {
      description: `Find existing bugs, tickets or incidents in Jira project ${projectKey}, newest first, e.g. by error code and service ("webhook 502") or by tenant label (tenant-a). Combine free text with optional filters. Use before create_bug to check whether the problem is already tracked.`,
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        text: z.string().max(200).optional().describe("Free-text search over summary, description and comments, e.g. 'payment 500'"),
        status: z.string().max(40).optional().describe('Exact status name: "To Do", "In Progress", "In Review" or "Done"'),
        priority: z.enum(PRIORITIES).optional().describe("Exact priority"),
        label: label.optional().describe("Only issues with this label, e.g. tenant-a"),
        issueType: z.string().max(40).optional().describe('Issue type, e.g. "Bug"'),
        unresolvedOnly: z.boolean().default(false).describe("Exclude issues whose status is in the Done category"),
        maxResults: z.number().int().min(1).max(50).default(10).describe("Maximum issues to return (1-50)"),
      },
    },
    async (params) =>
      guarded(async () => {
        const { issues, jql } = await jira.search(params);
        return { mode: jira.mode, jql, count: issues.length, issues };
      })
  );

  // ── get_issue ─────────────────────────────────────────────────
  server.registerTool(
    "get_issue",
    {
      description: "Get one Jira issue with its description, environment, assignee and the latest comments (plain text).",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: { key: issueKey },
    },
    async ({ key }) => guarded(() => jira.getIssue(key))
  );

  // ── get_sla_targets ───────────────────────────────────────────
  // Same data as the jira://sla-policy resource, exposed as a tool because resources are
  // application-controlled: a client like Claude Desktop does not let the model read them on its own.
  server.registerTool(
    "get_sla_targets",
    {
      description:
        "Look up the SLA policy: priority, first-response minutes and resolution hours for a tenant tier and impact. Read-only; does not call Jira. Use it to classify impact and quote response targets before create_bug. Omit a filter to list every matching rule.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        tenantTier: z.enum(TIERS).optional().describe("Customer tier; omit to list all tiers"),
        impact: z.enum(IMPACTS).optional().describe("outage | degraded | minor; omit to list all impacts"),
      },
    },
    async ({ tenantTier, impact }) => {
      const tiers = tenantTier ? [tenantTier] : [...TIERS];
      const impacts = impact ? [impact] : [...IMPACTS];
      const rules = tiers.flatMap((t) => impacts.map((i) => ({ tenantTier: t, impact: i, ...SLA_POLICY[t][i] })));
      return ok({ rules, impactDefinitions: IMPACT_DEFINITIONS });
    }
  );

  // ── create_bug ────────────────────────────────────────────────
  server.registerTool(
    "create_bug",
    {
      description:
        "File a new Bug (ticket) for an incident in Jira. Search with search_issues first. Priority comes from an explicit priority, or from the SLA policy (see get_sla_targets) when tenantTier and impact are given, otherwise Medium. The result includes the applied SLA targets. Refuses to create a duplicate of an unresolved bug with the same summary unless allowDuplicate is true.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        summary: z.string().trim().min(5).max(255).describe("One-line summary, e.g. 'Webhook deliveries fail with 502 for tenant-a'"),
        description: z.string().trim().min(10).max(10_000).describe("What happened, impact, evidence (error codes, request IDs) and suspected cause"),
        environment: z.string().max(500).optional().describe("Where it happens, e.g. 'prod / tenant-a / us-east'"),
        priority: z.enum(PRIORITIES).optional().describe("Explicit priority; overrides the SLA policy"),
        tenantTier: z.enum(TIERS).optional().describe("Customer tier, used with impact to derive priority"),
        impact: z.enum(IMPACTS).optional().describe("outage | degraded | minor (see get_sla_targets)"),
        labels: z.array(label).max(10).default([]).describe("Labels such as tenant-a, webhook, tls"),
        allowDuplicate: z.boolean().default(false).describe("Create even if an unresolved bug with the same summary exists"),
      },
    },
    async ({ summary, description, environment, priority, tenantTier, impact, labels, allowDuplicate }) => {
      if (!priority && (tenantTier ? !impact : !!impact)) { // one of the pair without the other
        return fail("Pass both tenantTier and impact to derive priority from the SLA policy, or pass priority directly.");
      }
      const sla = !priority && tenantTier && impact ? priorityFor(tenantTier, impact) : undefined;
      const finalPriority: Priority = priority ?? sla?.priority ?? "Medium";
      const prioritySource = priority ? "explicit" : sla ? `sla-policy (${tenantTier} × ${impact})` : "default";

      return guarded(async () => {
        if (!allowDuplicate) { // idempotency guard: the same incident reported twice should not create two bugs
          const { issues } = await jira.search({ text: summary, issueType: "Bug", unresolvedOnly: true, maxResults: 10 });
          const dup = issues.find((i) => i.summary.trim().toLowerCase() === summary.toLowerCase());
          if (dup) throw new JiraError(`An unresolved bug with this summary already exists: ${dup.key} (${dup.status}, ${dup.url}). Use add_comment on it, or set allowDuplicate to true.`, "bad_request");
        }
        const created = await jira.createBug({ summary, description, environment, priority: finalPriority, labels });
        return {
          mode: jira.mode, created, prioritySource, ...(sla ? { sla } : {}),
          // Mock issues live in memory: say so, so the agent does not cite a key that vanishes after a restart
          ...(jira.mode === "mock" ? { persistence: "Mock mode: this issue exists only until the Jira-MCP server restarts." } : {}),
        };
      });
    }
  );

  // ── add_comment ───────────────────────────────────────────────
  server.registerTool(
    "add_comment",
    {
      description: "Add a comment to an existing Jira issue, e.g. new evidence, a customer update or a runbook link. Comments cannot be edited or deleted through this server.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        key: issueKey,
        body: z.string().trim().min(3).max(5_000).describe("Comment text; blank lines start new paragraphs"),
      },
    },
    async ({ key, body }) => guarded(async () => ({ key, comment: await jira.addComment(key, body) }))
  );
}
