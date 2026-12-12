// MCP tools: search_logs, get_error_summary, correlate_request and classify_failure (tenant-scoped, masked text
// only), get_tenant_risk (counts for every tenant, no log text) and list_deploys (platform deploy history).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { logger, runtime as defaultRuntime } from "./runtime.js";
import type { ToolRuntime } from "./shared/observability.js";
import { LogService, UnknownSourceError, UnknownTenantError, resolveWindow } from "./logs.js";
import { LEVELS, LogSourceUnavailableError, REQUEST_ID, TENANT_ID, TenantRequiredError } from "./sources/types.js";
import { DeployHistory } from "./deploys.js";

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

async function guarded<T>(fn: () => Promise<T>) {
  try {
    return ok(await fn());
  } catch (err) {
    if (err instanceof UnknownTenantError || err instanceof TenantRequiredError || err instanceof LogSourceUnavailableError || err instanceof UnknownSourceError) return fail(err.message);
    logger.error("unexpected_error", { error: (err as Error).message, stack: (err as Error).stack });
    return fail("Unexpected error while reading logs. See the server log for details.");
  }
}

// Reading logs writes only an audit line, never changes data: read-only for clients
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const MASKING = "PII (emails, IPs, phone numbers, tokens and Basic credentials, API keys, card numbers) is replaced with placeholders such as [EMAIL] before results are returned.";

// runtime can be injected by tests; production uses the default (rate limits, structured logs, caller identity)
export function registerTools(server: McpServer, logs: LogService, runtime: ToolRuntime = defaultRuntime, deploys = new DeployHistory([])): void {
  const { logged } = runtime;
  const tenantId = z.string().trim().toLowerCase().regex(TENANT_ID, "Tenant IDs look like tenant-a").describe("Tenant to query, e.g. tenant-a. Every query covers exactly one tenant.");
  // The configured sources become an enum, so a call can only name one that exists
  const names = logs.sourceNames();
  const source = z.enum(names as [string, ...string[]]).optional()
    .describe(`Log backend to read: ${names.join(", ")}. Default ${logs.defaultSource}; leave it out unless the engineer names a backend. The response says which source answered.`);
  const window = {
    sinceMinutes: z.number().int().min(1).max(10_080).default(1440).describe("Look back this many minutes from now (max 7 days). Ignored when from is set."),
    from: z.iso.datetime({ offset: true }).optional().describe("Window start, ISO 8601"),
    to: z.iso.datetime({ offset: true }).optional().describe("Window end, ISO 8601 (default now)"),
  };

  // ── search_logs ───────────────────────────────────────────────
  server.registerTool(
    "search_logs",
    {
      description: `Search one tenant's application logs, newest first. Filter by service, level, HTTP status, error code and free text (matched against masked text). Use get_error_summary first for an overview, then search_logs for examples. The response names the source that answered and its nativeQuery (the query in that backend's own language, e.g. LQL for OCI Logging). ${MASKING}`,
      annotations: READ_ONLY,
      inputSchema: {
        tenantId,
        text: z.string().trim().max(200).optional().describe("Free text in message, route, upstream or request ID, e.g. 'upstream connect error'. Empty means no text filter."),
        service: z.string().trim().toLowerCase().max(50).optional().describe("Service, e.g. webhooks, payments-api, auth, reporting, search, delivery-queue"),
        level: z.enum(LEVELS).optional().describe("Exact level"),
        minLevel: z.enum(LEVELS).optional().describe("This level or more severe, e.g. warn"),
        status: z.number().int().min(100).max(599).optional().describe("Exact HTTP status, e.g. 502"),
        errorCode: z.string().trim().max(40).optional().describe('Exact error code, e.g. "502" or "ERR-429"'),
        ...window,
        limit: z.number().int().min(1).max(100).default(20).describe("Maximum records to return (1-100)"),
        source,
      },
    },
    logged("search_logs", async ({ sinceMinutes, from, to, ...p }) =>
      guarded(() => logs.search({ ...p, window: resolveWindow({ sinceMinutes, from, to }) })))
  );

  // ── get_error_summary ─────────────────────────────────────────
  server.registerTool(
    "get_error_summary",
    {
      description: `Start here when a customer reports an incident or failing requests. Summarize one tenant's errors in a time window: total and error counts, error rate, and groups by service + HTTP status + error code with first/last seen, lastSeenMinutesAgo, top routes, a sample message and request IDs. Each group includes docsQuery, a ready-made query for the runbook search. Also returns the tenant's support tier. Use lastSeenMinutesAgo to tell whether a failure is still happening: if the latest error is hours old, say it stopped (or that recent logs are missing), not that it is ongoing. One tenant per call: to check whether an issue is tenant-specific or platform-wide, call it once for each tenant listed in logs://sources (tenant-a to tenant-d). ${MASKING}`,
      annotations: READ_ONLY,
      inputSchema: {
        tenantId,
        service: z.string().trim().toLowerCase().max(50).optional().describe("Only this service"),
        ...window,
        source,
      },
    },
    logged("get_error_summary", async ({ tenantId, service, sinceMinutes, from, to, source }) =>
      guarded(() => logs.errorSummary(tenantId, resolveWindow({ sinceMinutes, from, to }), service, "get_error_summary", source)))
  );

  // ── get_tenant_risk ───────────────────────────────────────────
  server.registerTool(
    "get_tenant_risk",
    {
      description: "Internal overview for support engineers: every tenant in one call, ranked by error rate in a time window, with record and error counts, 5xx count, the top error (service + status + error code), minutes since the latest error and sharedFailures (the same failure in two or more tenants, each with at least 3 failures and a tenth of the largest count, and not each against its own outside host: a platform problem). notShared lists look-alikes that are not shared, with the reason. Returns counts only, never log lines. Use it for questions about the whole platform (\"which tenants are hurting right now?\") or to compare tenants before calling a failure platform-wide; use get_error_summary for one tenant's details. as_of is the newest log in the source: say the figures are as of that time. Never quote one tenant's figures to another tenant.",
      annotations: READ_ONLY,
      inputSchema: {
        service: z.string().trim().toLowerCase().max(50).optional().describe("Only this service, e.g. webhooks"),
        ...window,
        source,
      },
    },
    logged("get_tenant_risk", async ({ service, sinceMinutes, from, to, source }) =>
      guarded(() => logs.tenantRisk(resolveWindow({ sinceMinutes, from, to }), service, source)))
  );

  // ── correlate_request ─────────────────────────────────────────
  server.registerTool(
    "correlate_request",
    {
      description: `Follow one request across services: every record with this request ID in one tenant's logs, oldest first, as a timeline with each record's offset from the first, the path (e.g. delivery-queue → webhooks), the first failing hop and the outcome. Take request IDs from get_error_summary (sampleRequestIds) or search_logs. Searches only the given tenant: an ID from another tenant finds nothing. ${MASKING}`,
      annotations: READ_ONLY,
      inputSchema: {
        tenantId,
        requestId: z.string().trim().regex(REQUEST_ID, "Request IDs look like req_l9xcd16f").describe("Request ID, e.g. req_l9xcd16f"),
        ...window,
        sinceMinutes: window.sinceMinutes.default(10_080).describe("Look back this many minutes from now (default and max 7 days). Ignored when from is set."),
        source,
      },
    },
    logged("correlate_request", async ({ tenantId, requestId, sinceMinutes, from, to, source }) =>
      guarded(() => logs.correlate(tenantId, requestId, resolveWindow({ sinceMinutes, from, to }), source)))
  );

  // ── classify_failure ──────────────────────────────────────────
  server.registerTool(
    "classify_failure",
    {
      description: "Classify one tenant's failures in a window. For each error group (service + status + error code): a category (upstream_unreachable, timeout, rate_limited, backlog, job_stalled or unknown) with the rule that matched as evidence, likelySide (customer, \"platform (deploy lead)\" or unknown) with the reason, when the failure really started (looked up over 7 days, so it may be before the window), and deployLead: a deploy of that service in the 24 hours before the first error. Rules read HTTP status, error code, upstream host and latency first, message words only when those say nothing. A deploy lead is a lead, not proof; say so. unknown means no rule matched: read examples with search_logs. Whether other tenants have the same failure: get_tenant_risk. Returns no log text.",
      annotations: READ_ONLY,
      inputSchema: {
        tenantId,
        service: z.string().trim().toLowerCase().max(50).optional().describe("Only this service"),
        ...window,
        source,
      },
    },
    logged("classify_failure", async ({ tenantId, service, sinceMinutes, from, to, source }) =>
      guarded(() => logs.classify(tenantId, resolveWindow({ sinceMinutes, from, to }), service, deploys, source)))
  );

  // ── list_deploys ──────────────────────────────────────────────
  // The service list comes from the deploy history, so a call can only name a service that has deploys
  const known = deploys.services();
  const deployService = known.length > 0
    ? z.enum(known as [string, ...string[]]).describe(`Only this service: ${known.join(", ")}`)
    : z.string().trim().toLowerCase().max(50).describe("Only this service");
  server.registerTool(
    "list_deploys",
    {
      description: "Deploys in a time window, newest first: service, version, previous version, status (succeeded or rolled_back), a one-line summary and minutesAgo. Platform history, not tenant data. Use it when a failure starts suddenly or appears in several tenants: compare the first error's time with the deploys of that service. A deploy shortly before the first error is a lead, not proof; say so.",
      annotations: READ_ONLY,
      inputSchema: { service: deployService.optional(), ...window },
    },
    logged("list_deploys", async ({ service, sinceMinutes, from, to }) =>
      guarded(async () => deploys.list(resolveWindow({ sinceMinutes, from, to }), service)))
  );
}
