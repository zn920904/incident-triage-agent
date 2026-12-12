// MCP tools: search_issues, get_issue, get_sla_targets, get_queue_health, create_bug, add_comment.
// Inputs are validated with Zod; Jira failures become isError results with safe messages.
// The two writes never run unseen: the first call returns a preview and writes nothing; the write happens only
// when the person answers yes through the client (elicitation) or a second call carries the preview's token.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { logger, runtime as defaultRuntime } from "./runtime.js";
import { TTLCache, type ToolRuntime } from "./shared/observability.js";
import { config } from "./runtime.js";
import { JiraError, PRIORITIES, type JiraClient, type Priority } from "./jira/types.js";
import { IMPACTS, IMPACT_DEFINITIONS, PRIORITY_TARGET_HOURS, SLA_POLICY, TIERS, priorityFor } from "./sla.js";
import { WriteRefused, canonical, sign, verify } from "./confirm.js";

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const CONFIRM = z.string().max(100).optional().describe("The token from the preview call, to write exactly that preview");

// Expected Jira failures pass their message through; anything else is logged and reported generically
async function guarded<T>(fn: () => Promise<T>) {
  try {
    return ok(await fn());
  } catch (err) {
    if (err instanceof JiraError) return fail(err.message);
    logger.error("unexpected_error", { error: (err as Error).message, stack: (err as Error).stack });
    return fail("Unexpected error while talking to Jira. See the server log for details.");
  }
}

// runtime can be injected by tests; production uses the default (rate limits, structured logs, caller identity)
export function registerTools(server: McpServer, jira: JiraClient, projectKey: string, runtime: ToolRuntime = defaultRuntime): void {
  const { logged } = runtime;
  // get_issue results are kept for JIRA_ISSUE_CACHE_TTL_MS (30 s): an agent often reads the same issue several times
  // in one triage, and each live read is a network round trip. add_comment drops the entry so the new comment shows.
  // Changes made in Jira's own UI can take up to the TTL to appear; results say cached: true when they come from here.
  const issueCache = new TTLCache<object>();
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
        status: z.string().trim().max(40).optional().describe('Exact status name: "To Do", "In Progress", "In Review" or "Done"'),
        priority: z.enum(PRIORITIES).optional().describe("Exact priority"),
        label: label.optional().describe("Only issues with this label, e.g. tenant-a"),
        issueType: z.string().trim().max(40).optional().describe('Issue type, e.g. "Bug"'),
        unresolvedOnly: z.boolean().default(false).describe("Exclude issues whose status is in the Done category"),
        maxResults: z.number().int().min(1).max(50).default(10).describe("Maximum issues to return (1-50)"),
      },
    },
    logged("search_issues", async (params) =>
      guarded(async () => {
        const { issues, jql } = await jira.search(params);
        return { mode: jira.mode, jql, count: issues.length, issues };
      }))
  );

  // ── get_issue ─────────────────────────────────────────────────
  server.registerTool(
    "get_issue",
    {
      description: "Get one Jira issue with its description, environment, assignee and the latest comments (plain text).",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: { key: issueKey },
    },
    logged("get_issue", async ({ key }) => {
      const cached = issueCache.get(key);
      if (cached) return ok({ ...cached, cached: true });
      return guarded(async () => {
        const issue = await jira.getIssue(key);
        issueCache.set(key, issue, config.settings.JIRA_ISSUE_CACHE_TTL_MS); // errors are never cached
        return issue;
      });
    })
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
    logged("get_sla_targets", async ({ tenantTier, impact }) => {
      const tiers = tenantTier ? [tenantTier] : [...TIERS];
      const impacts = impact ? [impact] : [...IMPACTS];
      const rules = tiers.flatMap((t) => impacts.map((i) => ({ tenantTier: t, impact: i, ...SLA_POLICY[t][i] })));
      return ok({ rules, impactDefinitions: IMPACT_DEFINITIONS });
    })
  );

  // ── get_queue_health ──────────────────────────────────────────
  server.registerTool(
    "get_queue_health",
    {
      description: `Internal overview of the open incident queue in project ${projectKey}: unresolved Bugs (by default) by priority, which are past their resolution target and the oldest one. The target for a priority is the shortest resolutionHours the SLA policy gives it (see get_sla_targets). Use it for questions about the queue ("how is the backlog?", "what is overdue?"), not for a single incident. as_of is when Jira was read: say the figures are as of that time. For one tenant, pass its label (e.g. tenant-a).`,
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        label: label.optional().describe("Only issues with this label, e.g. tenant-a"),
        issueType: z.string().trim().max(40).default("Bug").describe('Issue type to count (default "Bug", so tasks and stories do not count as incidents); "all" counts every type'),
      },
    },
    logged("get_queue_health", async ({ label: lbl, issueType }) =>
      guarded(async () => {
        const LIMIT = 100;
        const type = issueType.toLowerCase() === "all" ? undefined : issueType;
        const { issues } = await jira.search({ unresolvedOnly: true, label: lbl, issueType: type, maxResults: LIMIT });
        const now = Date.now();
        const byPriority: Record<string, number> = Object.fromEntries(PRIORITIES.map((p) => [p, 0]));
        const rows = issues.map((i) => {
          const created = Date.parse(i.created);
          const ageHours = Number.isNaN(created) ? null : Math.round(((now - created) / 3_600_000) * 10) / 10;
          const targetHours = PRIORITY_TARGET_HOURS[i.priority as Priority] ?? null;
          byPriority[i.priority ?? "None"] = (byPriority[i.priority ?? "None"] ?? 0) + 1;
          return { key: i.key, summary: i.summary, priority: i.priority, status: i.status, ageHours, targetHours };
        });
        const overdue = rows
          .filter((r) => r.ageHours !== null && r.targetHours !== null && r.ageHours > r.targetHours)
          .sort((a, b) => (b.ageHours! - b.targetHours!) - (a.ageHours! - a.targetHours!));
        // oldest by the exact creation time: ages are rounded to 0.1 h, so two issues minutes apart can tie
        const oldestIssue = issues.filter((i) => !Number.isNaN(Date.parse(i.created))).sort((a, b) => Date.parse(a.created) - Date.parse(b.created))[0];
        const oldest = oldestIssue && rows.find((r) => r.key === oldestIssue.key);
        return {
          mode: jira.mode,
          as_of: new Date(now).toISOString(),
          issueType: type ?? "all",
          ...(lbl ? { label: lbl } : {}),
          open_total: rows.length,
          open_by_priority: byPriority,
          past_target_count: overdue.length,
          past_target: overdue,
          ...(oldest ? { oldest_open: oldest } : {}),
          target_hours: PRIORITY_TARGET_HOURS,
          ...(issues.length === LIMIT ? { truncated: `Only the ${LIMIT} newest unresolved issues were counted.` } : {}),
        };
      }))
  );

  // ── confirm before write ──────────────────────────────────────
  // One flow for both writes. Prefixes say who stopped a write: "refused:" is this server (a stale or wrong
  // token, a duplicate), "jira refused:" is Jira, "not written:" is the person.
  async function confirmBeforeWrite(
    tool: "create_bug" | "add_comment",
    args: Record<string, unknown>,
    confirm: string | undefined,
    preview: () => Promise<string>,
    write: () => Promise<object>,
  ) {
    const payload = canonical(tool, args);
    try {
      if (confirm) {
        verify(payload, confirm);
        const result = await write();
        logger.info("jira_write", { tool, confirmedBy: "token" }); // who confirmed, never the content
        return ok({ ...result, confirmedBy: "token" });
      }
      const summary = await preview();
      // A client that can ask its user (elicitation) gets a yes/no from the person, not from the model
      if (server.server.getClientCapabilities()?.elicitation) {
        const answer = await server.server.elicitInput({
          message: `${summary}\n\nWrite it?`,
          requestedSchema: { type: "object", properties: { write: { type: "boolean", title: "Write this to Jira" } }, required: ["write"] },
        });
        if (answer.action === "accept" && answer.content?.write === true) {
          const result = await write();
          logger.info("jira_write", { tool, confirmedBy: "user" });
          return text(`confirmed by the user; written:\n${JSON.stringify({ ...result, confirmedBy: "user" }, null, 2)}`);
        }
        logger.info("jira_write_declined", { tool, action: answer.action });
        return text(`${summary}\n\nnot written: the user said ${answer.action === "accept" ? "no" : answer.action}`);
      }
      logger.info("jira_write_previewed", { tool });
      return text(`${summary}\n\nShow this preview to the person you are working with. To write it, call ${tool} again with the same arguments and confirm: "${sign(payload)}" (valid 5 minutes).`);
    } catch (err) {
      if (err instanceof WriteRefused) return fail(`refused: ${err.message}`);
      if (err instanceof JiraError) return fail(`jira refused: ${err.message}`);
      logger.error("unexpected_error", { error: (err as Error).message, stack: (err as Error).stack });
      return fail("Unexpected error while talking to Jira. See the server log for details.");
    }
  }
  const target = jira.mode === "mock" ? `mock Jira (in memory), project ${projectKey}` : `Jira Cloud, project ${projectKey}`;
  const indent = (t: string) => t.split("\n").map((l) => `    ${l}`).join("\n");

  // ── create_bug ────────────────────────────────────────────────
  server.registerTool(
    "create_bug",
    {
      description:
        "File a new Bug (ticket) for an incident in Jira. Nothing is written unseen: the first call returns a preview (fields, priority from the SLA policy, similar open bugs) and, if the client cannot ask the person directly, a confirm token. Call again with the same arguments and that token to create it. Search with search_issues first. Priority comes from an explicit priority, or from the SLA policy (see get_sla_targets) when tenantTier and impact are given, otherwise Medium. Refuses a duplicate of an unresolved bug with the same summary unless allowDuplicate is true.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        summary: z.string().trim().min(5).max(255).describe("One-line summary, e.g. 'Webhook deliveries fail with 502 for tenant-a'"),
        description: z.string().trim().min(10).max(10_000).describe("What happened, impact, evidence (error codes, request IDs) and suspected cause"),
        environment: z.string().trim().max(500).optional().describe("Where it happens, e.g. 'prod / tenant-a / us-east'"),
        priority: z.enum(PRIORITIES).optional().describe("Explicit priority; overrides the SLA policy"),
        tenantTier: z.enum(TIERS).optional().describe("Customer tier, used with impact to derive priority"),
        impact: z.enum(IMPACTS).optional().describe("outage | degraded | minor (see get_sla_targets)"),
        labels: z.array(label).max(10).default([]).describe("Labels such as tenant-a, webhook, tls"),
        allowDuplicate: z.boolean().default(false).describe("Create even if an unresolved bug with the same summary exists"),
        confirm: CONFIRM,
      },
    },
    logged("create_bug", async ({ confirm, ...args }) => {
      const { summary, description, environment, priority, tenantTier, impact, labels, allowDuplicate } = args;
      if (!priority && (tenantTier ? !impact : !!impact)) { // one of the pair without the other
        return fail("refused: pass both tenantTier and impact to derive priority from the SLA policy, or pass priority directly.");
      }
      const sla = !priority && tenantTier && impact ? priorityFor(tenantTier, impact) : undefined;
      const finalPriority: Priority = priority ?? sla?.priority ?? "Medium";
      const prioritySource = priority ? "explicit" : sla ? `sla-policy (${tenantTier} × ${impact})` : "default";
      // idempotency guard: the same incident reported twice should not create two bugs. Checked in the preview,
      // so the person is never asked to approve a duplicate, and again at write time, since minutes may pass.
      const duplicateCheck = async () => {
        if (allowDuplicate) return [];
        const { issues } = await jira.search({ text: summary, issueType: "Bug", unresolvedOnly: true, maxResults: 10 });
        const dup = issues.find((i) => i.summary.trim().toLowerCase() === summary.toLowerCase());
        if (dup) throw new WriteRefused(`an unresolved bug with this summary already exists: ${dup.key} (${dup.status}, ${dup.url}). Use add_comment on it, or set allowDuplicate to true.`);
        return issues;
      };

      return confirmBeforeWrite("create_bug", args, confirm,
        async () => {
          const similar = (await duplicateCheck()).slice(0, 3);
          return [
            "This bug has NOT been created. Preview:",
            `  target: ${target}, issue type Bug`,
            `  summary: ${summary}`,
            `  priority: ${finalPriority} (${prioritySource})${sla ? `; first response ${sla.firstResponseMinutes} min, resolution ${sla.resolutionHours} h` : ""}`,
            `  labels: ${labels.length ? labels.join(", ") : "none"}`,
            ...(environment ? [`  environment: ${environment}`] : []),
            `  similar open bugs: ${similar.length ? similar.map((i) => `${i.key} "${i.summary}" (${i.status})`).join("; ") : "none"}`,
            "  description:",
            indent(description),
          ].join("\n");
        },
        async () => {
          await duplicateCheck();
          const created = await jira.createBug({ summary, description, environment, priority: finalPriority, labels });
          return {
            mode: jira.mode, created, prioritySource, ...(sla ? { sla } : {}),
            // Mock issues live in memory: say so, so the agent does not cite a key that vanishes after a restart
            ...(jira.mode === "mock" ? { persistence: "Mock mode: this issue exists only until the Jira-MCP server restarts." } : {}),
          };
        });
    })
  );

  // ── add_comment ───────────────────────────────────────────────
  server.registerTool(
    "add_comment",
    {
      description: "Add a comment to an existing Jira issue, e.g. new evidence, a customer update or a runbook link. Nothing is written unseen: the first call returns a preview (the issue and the exact comment) and, if the client cannot ask the person directly, a confirm token. Call again with the same key, body and that token to post it. Comments cannot be edited or deleted through this server.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        key: issueKey,
        body: z.string().trim().min(3).max(5_000).describe("Comment text; blank lines start new paragraphs"),
        confirm: CONFIRM,
      },
    },
    logged("add_comment", async ({ key, body, confirm }) =>
      confirmBeforeWrite("add_comment", { key, body }, confirm,
        async () => {
          // Reading the issue first means a missing key fails here, before anyone is asked to approve
          const issue = await jira.getIssue(key);
          return [
            "This comment has NOT been posted. Preview:",
            `  target: ${target}`,
            `  issue: ${issue.key} "${issue.summary}" (${issue.status}${issue.priority ? `, ${issue.priority}` : ""}), ${issue.comments.length} comment(s) so far`,
            "  comment:",
            indent(body),
          ].join("\n");
        },
        async () => {
          const comment = await jira.addComment(key, body);
          issueCache.invalidate(key);
          return { key, comment };
        }))
  );
}
