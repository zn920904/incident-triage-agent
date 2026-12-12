// MCP tools on L7 metrics: get_service_metrics (request rate, 5xx and 4xx counts, p95 latency for one service over a
// window, from the metrics file or the OCI Monitoring mock) and correlate_metrics (when a failure began, lined up with
// stack-trace fingerprints from the logs and the deploy history). Counts, code and latencies: no personal data.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { logger, runtime as defaultRuntime } from "./runtime.js";
import type { ToolRuntime } from "./shared/observability.js";
import { LogService, UnknownSourceError, UnknownTenantError, resolveWindow } from "./logs.js";
import { LogSourceUnavailableError } from "./sources/types.js";
import { DeployHistory } from "./deploys.js";
import { correlateMetrics } from "./correlate.js";
import { TENANT_ID } from "./sources/types.js";
import { MetricsService, UnknownServiceError } from "./metrics/service.js";
import { MetricSourceUnavailableError, STEPS } from "./metrics/types.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

const answer = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
async function guarded(fn: () => Promise<unknown>) {
  try {
    return answer(await fn());
  } catch (err) {
    if (err instanceof UnknownTenantError || err instanceof UnknownServiceError || err instanceof UnknownSourceError || err instanceof MetricSourceUnavailableError || err instanceof LogSourceUnavailableError) {
      return { isError: true, content: [{ type: "text" as const, text: err.message }] };
    }
    logger.error("unexpected_error", { error: (err as Error).message, stack: (err as Error).stack });
    return { isError: true, content: [{ type: "text" as const, text: "Unexpected error while reading metrics. See the server log for details." }] };
  }
}

export function registerMetricTools(server: McpServer, metrics: MetricsService, ctx: { logs: LogService; deploys: DeployHistory }, runtime: ToolRuntime = defaultRuntime): void {
  const names = metrics.sourceNames();
  const logNames = ctx.logs.sourceNames();
  server.registerTool(
    "get_service_metrics",
    {
      description: `L7 metrics for one service over a time window, as a series of steps: requests, 5xx and 4xx counts, 5xx rate and p95 latency (estimated from a latency histogram, as Prometheus's histogram_quantile does). Also totals, the worst step for 5xx rate and for latency, and the median step p95. Leave tenantId out for the whole service across tenants (counts only, so no tenant's data is exposed); give it to see one tenant. Use it to see when a failure began and how large it is, next to get_error_summary (what the errors say) and list_deploys (what changed). The response names the source and its nativeQuery (MQL for the OCI Monitoring mock). Steps are aligned to multiples of the step, so the first point may start before the window.`,
      annotations: READ_ONLY,
      inputSchema: {
        service: z.string().trim().toLowerCase().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Services look like payments-api").max(50).describe("Service, e.g. webhooks, payments-api, auth, public-api, reporting, search"),
        tenantId: z.string().trim().toLowerCase().regex(TENANT_ID, "Tenant IDs look like tenant-a").optional().describe("Only this tenant, e.g. tenant-a. Leave out for all tenants together."),
        sinceMinutes: z.number().int().min(5).max(10_080).default(1440).describe("Look back this many minutes from now (max 7 days). Ignored when from is set."),
        from: z.iso.datetime({ offset: true }).optional().describe("Window start, ISO 8601"),
        to: z.iso.datetime({ offset: true }).optional().describe("Window end, ISO 8601 (default now)"),
        step: z.enum(Object.keys(STEPS) as [keyof typeof STEPS, ...(keyof typeof STEPS)[]]).optional().describe("Step between points. Default: the smallest that gives at most 120 points."),
        source: z.enum(names as [string, ...string[]]).optional().describe(`Metric backend: ${names.join(", ")}. Default ${metrics.defaultSource}; leave it out unless the engineer names a backend.`),
      },
    },
    runtime.logged("get_service_metrics", async ({ sinceMinutes, from, to, ...p }) =>
      guarded(() => metrics.serviceMetrics({ ...p, window: resolveWindow({ sinceMinutes, from, to }) })))
  );

  server.registerTool(
    "correlate_metrics",
    {
      description: "For one service, line up three signals over the last 7 days to say when the current failure began, how large it is, and whether it looks like a platform regression or a client-side problem: hourly L7 metrics (5xx and p95 latency: the bad period, before vs since, which tenants have at least 3 5xx), stack traces from the logs grouped by fingerprint (exception class + top frames of the platform's code: is one new since the failure began, and whose code threw it), and the deploy history (was that service deployed shortly before). Returns a verdict with likelySide (\"platform (deploy lead)\", platform, customer or unknown), a one-line finding and the reasons. A deploy before the failure is a lead, not proof: say so. Stack groups give code and counts across tenants; exception messages only for tenantId's own records. Use after get_error_summary, when you need to know whether the platform or the customer's side is failing.",
      annotations: READ_ONLY,
      inputSchema: {
        service: z.string().trim().toLowerCase().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Services look like payments-api").max(50).describe("Service, e.g. payments-api, webhooks, auth"),
        tenantId: z.string().trim().toLowerCase().regex(TENANT_ID, "Tenant IDs look like tenant-a").optional().describe("The reporting tenant, e.g. tenant-a: its exception messages are included. The analysis always covers the whole service."),
        to: z.iso.datetime({ offset: true }).optional().describe("End of the 7 days looked at, ISO 8601 (default now)"),
        logSource: z.enum(logNames as [string, ...string[]]).optional().describe(`Log backend for the stack traces: ${logNames.join(", ")}. Default ${ctx.logs.defaultSource}.`),
        metricSource: z.enum(names as [string, ...string[]]).optional().describe(`Metric backend: ${names.join(", ")}. Default ${metrics.defaultSource}.`),
      },
    },
    runtime.logged("correlate_metrics", async ({ to, ...p }) =>
      guarded(() => correlateMetrics({ logs: ctx.logs, metrics, deploys: ctx.deploys }, { ...p, to: to ? new Date(to) : undefined })))
  );
}
